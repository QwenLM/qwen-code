import { useState } from 'react';
import { CornerDownRightIcon, PaperclipIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  exceedsExpandedPromptLength,
  expandPromptWithReplyQuotes,
  formatReplyQuotePreview,
  MAX_QUOTED_PROMPT_LENGTH,
  parseReplyQuotesFromMessage,
} from '../../utils/reply-quote';
import { Button } from '../ui/button';
import type { ManagedInputBlock } from './managed-agent-provider';
import type {
  ManagedUserMessageCommand,
  ManagedUserMessageSnapshot,
} from './use-managed-user-messages';

export function ManagedUserMessageQueue({
  snapshot,
  command,
  active = false,
}: {
  snapshot: ManagedUserMessageSnapshot;
  command: (command: ManagedUserMessageCommand) => Promise<void>;
  active?: boolean;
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
  const queuedCount = snapshot.messages.filter(
    (message) => message.state === 'queued',
  ).length;
  const canSendNow = active && !snapshot.paused && queuedCount > 0;
  const resumeBlocked =
    busy ||
    snapshot.messages.some((message) => message.state === 'recovery_blocked');
  return (
    <section
      aria-label={t('managed.queue.title')}
      data-web-shell-queued-prompts=""
      data-managed-user-message-queue=""
      className="flex flex-col text-sm text-foreground"
    >
      <div
        className={`flex items-center justify-between gap-2 px-3 py-1.5 text-xs text-muted-foreground${snapshot.messages.length > 0 ? ' border-b border-border/60' : ''}`}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <CornerDownRightIcon
            className="size-3.5 shrink-0"
            aria-hidden="true"
          />
          <span className="truncate font-medium text-foreground">
            {t('managed.queue.title')}
          </span>
          {snapshot.paused && (
            <span className="shrink-0 text-amber-600 dark:text-amber-400">
              · {t('managed.queue.paused')}
            </span>
          )}
        </div>
        {(snapshot.paused || canSendNow) && (
          <div className="flex shrink-0 items-center gap-1.5">
            {snapshot.paused && (
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={resumeBlocked}
                onClick={() => void run({ action: 'resume' })}
              >
                {t('managed.queue.resume')}
              </Button>
            )}
            {canSendNow && (
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={busy || Boolean(editing)}
                onClick={() => void run({ action: 'send_now' })}
              >
                {t(queuedCount > 1 ? 'queue.sendAll' : 'queue.sendNow')}
              </Button>
            )}
          </div>
        )}
      </div>
      {snapshot.messages.length > 0 && (
        <div className="divide-y divide-border/50">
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
            const isEditing = editing?.id === message.id;
            const stateLabel = t(
              message.state === 'queued'
                ? 'managed.queue.waiting'
                : message.state === 'claimed'
                  ? 'managed.queue.claimed'
                  : 'managed.queue.blocked',
            );
            return (
              <div key={message.id} className="flex flex-col gap-1.5 px-3 py-2">
                {isEditing ? (
                  <>
                    <textarea
                      aria-label={t('managed.queue.edit')}
                      rows={2}
                      className="w-full resize-y rounded-md border border-input bg-background px-2 py-1.5 text-sm leading-snug text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
                      value={editing.text}
                      onChange={(event) =>
                        setEditing({ ...editing, text: event.target.value })
                      }
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span>{stateLabel}</span>
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={busy}
                          onClick={() => setEditing(undefined)}
                        >
                          {t('managed.queue.cancelEdit')}
                        </Button>
                        <Button
                          type="button"
                          variant="secondary"
                          size="xs"
                          disabled={
                            busy ||
                            (!editing.text.trim() &&
                              parsedMessage.quotes.length === 0)
                          }
                          onClick={() => {
                            const expanded =
                              parsedMessage.quotes.length > 0
                                ? expandPromptWithReplyQuotes(
                                    parsedMessage.quotes,
                                    editing.text,
                                  )
                                : editing.text;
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
                              expectedRevision: editing.revision,
                              input: [
                                { type: 'input_text', text: expanded },
                                ...files,
                              ],
                            });
                          }}
                        >
                          {t('managed.queue.save')}
                        </Button>
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      {parsedMessage.quotes.map((quote, index) => (
                        <div
                          key={`${quote.messageId}:${index}`}
                          className="truncate text-xs text-muted-foreground"
                        >
                          {formatReplyQuotePreview(quote.text)}
                        </div>
                      ))}
                      {parsedMessage.body && (
                        <div className="whitespace-pre-wrap break-words text-sm leading-snug">
                          {parsedMessage.body}
                        </div>
                      )}
                      {attachmentNames.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1 pt-0.5">
                          {attachmentNames.map((name, index) => (
                            <span
                              key={`${name}:${index}`}
                              className="inline-flex max-w-44 items-center gap-1 rounded border border-border bg-muted/60 px-1.5 py-0.5 text-xs text-muted-foreground"
                              title={name}
                            >
                              <PaperclipIcon
                                className="size-3 shrink-0"
                                aria-hidden="true"
                              />
                              <span className="truncate">{name}</span>
                            </span>
                          ))}
                        </div>
                      )}
                      {message.state === 'recovery_blocked' &&
                        message.turnId && (
                          <p className="text-xs text-amber-600 dark:text-amber-400">
                            {t('managed.queue.unknownDelivery')}
                          </p>
                        )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1 text-xs">
                      <span
                        className={
                          message.state === 'recovery_blocked'
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-muted-foreground'
                        }
                      >
                        {stateLabel}
                      </span>
                      {(message.state === 'queued' ||
                        message.state === 'recovery_blocked') && (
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
                            {t(
                              message.state === 'recovery_blocked' &&
                                message.turnId
                                ? 'managed.queue.discard'
                                : 'managed.queue.withdraw',
                            )}
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {error && (
        <div
          role="alert"
          className="border-t border-destructive/20 px-3 py-1.5 text-xs text-destructive"
        >
          {error}
        </div>
      )}
    </section>
  );
}
