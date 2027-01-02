import { ASSET_PREFIX } from '../../utils/composerTag';
import { parseReplyQuotesFromMessage } from '../../utils/reply-quote';
import type { Message } from '../../adapters/types';
import { isRetryableTurnErrorKind } from '../../adapters/transcriptToMessages';

export function hasManagedAsset(text: string, assetReference?: boolean) {
  return typeof assetReference === 'boolean'
    ? assetReference
    : parseReplyQuotesFromMessage(text).body.startsWith(ASSET_PREFIX);
}

export interface RetryableManagedTurnTarget {
  /** ID of the terminal `turn_error` system message to mark as retryable. */
  errorMessageId: string;
  /** Prompt text from the failed Turn's user message to resubmit. */
  promptText: string;
}

/**
 * Identifies whether the latest Managed Turn ended in a retryable `turn_error`
 * whose preceding user prompt can be safely resubmitted as plain text.
 *
 * Returns `undefined` if:
 * - sending is currently disallowed (`canRetryTurn === false`),
 * - no user prompt precedes the error,
 * - the user prompt had binary/file attachments we cannot reconstruct on retry,
 * - a newer non-error turn already followed the error, or
 * - the error message was already retried (`alreadyRetriedErrorId`).
 */
function managedTurnErrorKind(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const record = data as Record<string, unknown>;
  const kind = record['errorKind'] ?? record['code'];
  return typeof kind === 'string' ? kind : undefined;
}

export function findRetryableManagedTurnError(
  messages: readonly Message[],
  canRetryTurn: boolean,
  alreadyRetriedErrorId?: string,
): RetryableManagedTurnTarget | undefined {
  if (!canRetryTurn || messages.length === 0) return undefined;

  let errorIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message) continue;
    if (message.role === 'system' && message.variant === 'error') {
      if (message.source === 'turn_error') {
        if (
          !isRetryableTurnErrorKind(
            managedTurnErrorKind((message as { data?: unknown }).data),
          )
        ) {
          return undefined;
        }
        errorIndex = i;
        break;
      }
      // A newer retryable system error (for example an unconfirmed retry
      // admission) already owns the retry affordance; do not also mark an
      // older turn error so the UI never shows two Retry buttons.
      if (message.retryable === true) return undefined;
    }
    // Any subsequent user prompt or assistant output means a newer turn
    // superseded an older failure; stop searching.
    if (message.role === 'user' || message.role === 'assistant') {
      return undefined;
    }
  }

  if (errorIndex <= 0) return undefined;
  const errorMessage = messages[errorIndex];
  if (!errorMessage || errorMessage.id === alreadyRetriedErrorId) {
    return undefined;
  }

  for (let i = errorIndex - 1; i >= 0; i -= 1) {
    const candidate = messages[i];
    // No prompt started a background Turn, so there is none to send again.
    if (
      candidate?.role === 'system' &&
      candidate.source === 'background_notification_turn_started'
    ) {
      return undefined;
    }
    if (!candidate || candidate.role !== 'user') continue;
    // Do not silently drop file/image attachments when resending plain text.
    if (
      (candidate.images && candidate.images.length > 0) ||
      (candidate.files && candidate.files.length > 0)
    ) {
      return undefined;
    }
    const promptText = candidate.content.trim();
    if (!promptText || hasManagedAsset(promptText)) return undefined;
    return {
      errorMessageId: errorMessage.id,
      promptText,
    };
  }

  return undefined;
}

/**
 * Returns a message list with the matching `turn_error` system message flagged
 * `retryable: true` so `SystemMessage` surfaces the standard Retry affordance.
 */
export function markRetryableManagedTurnError(
  messages: Message[],
  errorMessageId: string | undefined,
): Message[] {
  if (!errorMessageId) return messages;
  let changed = false;
  const next = messages.map((message) => {
    if (
      message.role !== 'system' ||
      message.id !== errorMessageId ||
      message.retryable === true
    ) {
      return message;
    }
    changed = true;
    return { ...message, retryable: true };
  });
  return changed ? next : messages;
}
