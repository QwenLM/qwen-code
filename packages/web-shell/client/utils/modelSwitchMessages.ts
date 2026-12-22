import type { Message } from '../adapters/types.js';

export type MessageProjectionDelta =
  | {
      readonly kind: 'replace-one';
      readonly previous: readonly Message[];
      readonly index: number;
    }
  | {
      readonly kind: 'append-tail';
      readonly previous: readonly Message[];
      readonly appendedStartIndex: number;
    };

type StoredMessageProjectionDelta =
  | {
      readonly kind: 'replace-one';
      readonly previousRef: WeakRef<readonly Message[]>;
      readonly index: number;
    }
  | {
      readonly kind: 'append-tail';
      readonly previousRef: WeakRef<readonly Message[]>;
      readonly appendedStartIndex: number;
    };

// Hold `previous` weakly so long streaming runs do not retain a chain of
// superseded message arrays; active caches keep the immediate predecessor alive.
const messageProjectionDeltas = new WeakMap<
  readonly Message[],
  StoredMessageProjectionDelta
>();

export function recordMessageProjectionDelta(
  messages: readonly Message[],
  delta: MessageProjectionDelta,
): void {
  if (delta.previous === messages) return;
  messageProjectionDeltas.set(
    messages,
    delta.kind === 'replace-one'
      ? {
          kind: 'replace-one',
          previousRef: new WeakRef(delta.previous),
          index: delta.index,
        }
      : {
          kind: 'append-tail',
          previousRef: new WeakRef(delta.previous),
          appendedStartIndex: delta.appendedStartIndex,
        },
  );
}

export function getMessageProjectionDelta(
  messages: readonly Message[],
): MessageProjectionDelta | undefined {
  const stored = messageProjectionDeltas.get(messages);
  if (!stored) return undefined;
  const previous = stored.previousRef.deref();
  if (!previous) return undefined;
  return stored.kind === 'replace-one'
    ? { kind: 'replace-one', previous, index: stored.index }
    : {
        kind: 'append-tail',
        previous,
        appendedStartIndex: stored.appendedStartIndex,
      };
}

export function isModelSwitchMessage(message: Message): boolean {
  if (message.role !== 'system' || message.variant !== 'info') return false;
  return (
    message.source === 'model_switch_summary' ||
    (message.source === undefined &&
      message.content.startsWith('Model switched: '))
  );
}

/**
 * Returns `messages` with model-switch notices omitted. May return the input
 * array directly when nothing is filtered; callers must treat it as read-only.
 */
export function filterModelSwitchMessages(
  messages: readonly Message[],
): Message[] {
  let filtered: Message[] | undefined;
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!;
    if (isModelSwitchMessage(message)) {
      filtered ??= messages.slice(0, i);
    } else if (filtered) {
      filtered.push(message);
    }
  }
  return filtered ?? (messages as Message[]);
}
