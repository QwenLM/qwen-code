import { type ComponentProps, useState } from 'react';
import type { PromptFile } from '../../adapters/promptTypes';
import { useI18n } from '../../i18n';
import {
  exceedsExpandedPromptLength,
  expandPromptWithReplyQuotes,
  formatReplyQuotePreview,
  MAX_QUOTED_PROMPT_LENGTH,
  parseReplyQuotesFromMessage,
} from '../../utils/reply-quote';
import { ComposerStatusStack } from '../ComposerStatusStack';
import {
  QueuedPromptDisplay,
  type QueuedPrompt,
  type QueuedPromptBanner,
  type QueuedPromptInlineEditor,
} from '../QueuedPromptDisplay';
import type { ManagedInputBlock } from './managed-agent-provider';
import type {
  ManagedUserMessageCommand,
  ManagedUserMessageSnapshot,
} from './use-managed-user-messages';

type ManagedUserMessage = ManagedUserMessageSnapshot['messages'][number];

function decodeManagedInputFileName(uri: string): string {
  return decodeURIComponent(uri.slice('managed-input:///'.length));
}

function getManagedMessageText(message: ManagedUserMessage): string {
  return message.input
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');
}

function getManagedMessageFiles(message: ManagedUserMessage): PromptFile[] {
  return message.input.flatMap((block) =>
    block.type !== 'text' && block.resource
      ? [
          {
            name: decodeManagedInputFileName(block.resource.uri),
            media_type: block.resource.mimeType ?? 'application/octet-stream',
            ...(block.resource.text !== undefined
              ? { text: block.resource.text }
              : {}),
          },
        ]
      : [],
  );
}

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

  const seenIds = new Set<number>();
  const entries = snapshot.messages.map((message, index) => {
    let promptId =
      Number.isSafeInteger(message.sequence) && message.sequence > 0
        ? message.sequence
        : index + 1;
    while (seenIds.has(promptId)) promptId += 1;
    seenIds.add(promptId);
    const text = getManagedMessageText(message);
    const parsedMessage = parseReplyQuotesFromMessage(text);
    const files = getManagedMessageFiles(message);
    const isBlocked = message.state === 'recovery_blocked';
    const isQueued = message.state === 'queued';
    const isClaimed = message.state === 'claimed';
    const statusLabel = t(
      isQueued
        ? 'managed.queue.waiting'
        : isClaimed
          ? 'managed.queue.claimed'
          : 'managed.queue.blocked',
    );
    const prompt: QueuedPrompt = {
      id: promptId,
      text,
      ...(files.length > 0 ? { files } : {}),
      ...(isQueued
        ? { midTurnState: 'queued' as const, midTurnMessageId: message.id }
        : {}),
      statusLabel,
      statusTone: isClaimed ? 'loading' : isBlocked ? 'danger' : 'default',
      dataState: message.state,
      canEdit: isQueued,
      canDelete: isQueued || isBlocked,
      editLabel: t('managed.queue.edit'),
      deleteLabel: t(
        isBlocked && message.turnId
          ? 'managed.queue.discard'
          : 'managed.queue.withdraw',
      ),
      deleteShowLabel: isBlocked && Boolean(message.turnId),
      notice:
        isBlocked && message.turnId
          ? t('managed.queue.unknownDelivery')
          : undefined,
      actionsDisabled: busy,
    };
    return { promptId, message, parsedMessage, statusLabel, prompt };
  });

  const entryById = new Map(entries.map((entry) => [entry.promptId, entry]));
  const editingEntry = activeEditing
    ? entries.find((entry) => entry.message.id === activeEditing.id)
    : undefined;

  const inlineEditor: QueuedPromptInlineEditor | undefined =
    activeEditing && editingEntry
      ? {
          promptId: editingEntry.promptId,
          value: activeEditing.text,
          ariaLabel: t('managed.queue.edit'),
          statusLabel: editingEntry.statusLabel,
          quotePreviews: editingEntry.parsedMessage.quotes.map((quote) =>
            formatReplyQuotePreview(quote.text),
          ),
          saveLabel: t('managed.queue.save'),
          cancelLabel: t('managed.queue.cancelEdit'),
          saveDisabled:
            busy ||
            (!activeEditing.text.trim() &&
              editingEntry.parsedMessage.quotes.length === 0),
          cancelDisabled: busy,
          onChange: (text) => setEditing({ ...activeEditing, text }),
          onCancel: () => setEditing(undefined),
          onSave: () => {
            const { message, parsedMessage } = editingEntry;
            const expanded =
              parsedMessage.quotes.length > 0
                ? expandPromptWithReplyQuotes(
                    parsedMessage.quotes,
                    activeEditing.text,
                  )
                : activeEditing.text;
            if (
              parsedMessage.quotes.length > 0 &&
              exceedsExpandedPromptLength(expanded, MAX_QUOTED_PROMPT_LENGTH)
            ) {
              setError(
                t('replyQuote.promptTooLong', {
                  current: expanded.length,
                  max: MAX_QUOTED_PROMPT_LENGTH,
                }),
              );
              return;
            }
            const files: ManagedInputBlock[] = message.input.flatMap((block) =>
              block.resource
                ? [
                    {
                      type: 'input_file' as const,
                      name: decodeManagedInputFileName(block.resource.uri),
                      mime_type: block.resource.mimeType,
                      text: block.resource.text,
                    },
                  ]
                : [],
            );
            void run({
              action: 'edit',
              messageId: message.id,
              expectedRevision: activeEditing.revision,
              input: [{ type: 'input_text', text: expanded }, ...files],
            });
          },
        }
      : undefined;

  const banner: QueuedPromptBanner | undefined = snapshot.paused
    ? {
        title: isEmptyPaused
          ? t('managed.queue.pausedTitle')
          : `${t('managed.queue.title')} · ${t('managed.queue.paused')}`,
        notice: isEmptyPaused
          ? t('managed.queue.emptyPausedNotice')
          : undefined,
        action: {
          label: t(
            isEmptyPaused
              ? 'managed.queue.resumeEmpty'
              : 'managed.queue.resume',
          ),
          disabled: busy || hasBlocked,
          onClick: () => run({ action: 'resume' }),
        },
      }
    : undefined;

  const queuedProps: ComponentProps<typeof QueuedPromptDisplay> = {
    prompts: entries.map((entry) => entry.prompt),
    t,
    ariaLabel: t(
      isEmptyPaused ? 'managed.queue.pausedTitle' : 'managed.queue.title',
    ),
    paused: snapshot.paused,
    empty: isEmptyPaused,
    banner,
    inlineEditor,
    error,
    sendNowDisabled: busy || Boolean(activeEditing),
    showTurnScopeBadge: false,
    canMutateMidTurn: true,
    canInsertMidTurn: false,
    canSendMidTurnNow: canSendNow,
    onSendNow: () => run({ action: 'send_now' }),
    onEdit: (promptId) => {
      const entry = entryById.get(promptId);
      if (!entry || entry.message.state !== 'queued') return;
      setEditing({
        id: entry.message.id,
        revision: entry.message.revision,
        text: entry.parsedMessage.body,
      });
    },
    onDelete: (promptId) => {
      const entry = entryById.get(promptId);
      if (!entry) return;
      void run({
        action: 'withdraw',
        messageId: entry.message.id,
        expectedRevision: entry.message.revision,
      });
    },
  };

  if (!docked) return <QueuedPromptDisplay {...queuedProps} />;
  return <ComposerStatusStack queued={queuedProps} />;
}
