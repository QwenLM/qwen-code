import { useState } from 'react';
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
}: {
  snapshot: ManagedUserMessageSnapshot;
  command: (command: ManagedUserMessageCommand) => Promise<void>;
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
  return (
    <section
      aria-label={t('managed.queue.title')}
      className="flex flex-col gap-2 p-2 text-sm"
    >
      <div>
        {t('managed.queue.title')}
        {snapshot.paused && ` · ${t('managed.queue.paused')}`}
      </div>
      {snapshot.paused && (
        <Button
          disabled={
            busy ||
            snapshot.messages.some(
              (message) => message.state === 'recovery_blocked',
            )
          }
          onClick={() => void run({ action: 'resume' })}
        >
          {t('managed.queue.resume')}
        </Button>
      )}
      {snapshot.messages.map((message) => {
        const messageText = message.input
          .filter((block) => block.type === 'text')
          .map((block) => block.text ?? '')
          .join('\n');
        const parsedMessage = parseReplyQuotesFromMessage(messageText);
        return (
          <div
            key={message.id}
            className="flex flex-col gap-1 rounded border p-2"
          >
            {editing?.id === message.id ? (
              <textarea
                aria-label={t('managed.queue.edit')}
                value={editing.text}
                onChange={(event) =>
                  setEditing({ ...editing, text: event.target.value })
                }
              />
            ) : (
              <div className="whitespace-pre-wrap">
                {parsedMessage.quotes.map((quote, index) => (
                  <div
                    key={`${quote.messageId}:${index}`}
                    className="text-xs text-muted-foreground"
                  >
                    {formatReplyQuotePreview(quote.text)}
                  </div>
                ))}
                {parsedMessage.body ||
                  message.input
                    .filter((block) => block.type !== 'text')
                    .map((block) =>
                      block.resource
                        ? decodeURIComponent(
                            block.resource.uri.slice(
                              'managed-input:///'.length,
                            ),
                          )
                        : '',
                    )
                    .join('\n')}
              </div>
            )}
            {message.state === 'recovery_blocked' && message.turnId && (
              <p className="text-xs text-muted-foreground">
                {t('managed.queue.unknownDelivery')}
              </p>
            )}
            <div className="flex gap-2 text-xs text-muted-foreground">
              <span>
                {t(
                  message.state === 'queued'
                    ? 'managed.queue.waiting'
                    : message.state === 'claimed'
                      ? 'managed.queue.claimed'
                      : 'managed.queue.blocked',
                )}
              </span>
              {(message.state === 'queued' ||
                message.state === 'recovery_blocked') && (
                <>
                  {message.state === 'queued' && (
                    <Button
                      size="sm"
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
                    size="sm"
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
                      message.state === 'recovery_blocked' && message.turnId
                        ? 'managed.queue.discard'
                        : 'managed.queue.withdraw',
                    )}
                  </Button>
                </>
              )}
              {editing?.id === message.id && (
                <>
                  <Button
                    size="sm"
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
                      const files: ManagedInputBlock[] = message.input.flatMap(
                        (block) =>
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
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => setEditing(undefined)}
                  >
                    {t('managed.queue.cancelEdit')}
                  </Button>
                </>
              )}
            </div>
          </div>
        );
      })}
      {error && <div role="alert">{error}</div>}
    </section>
  );
}
