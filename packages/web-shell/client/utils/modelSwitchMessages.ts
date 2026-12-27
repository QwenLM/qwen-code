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

export interface HiddenModelSwitchScan {
  /** Visible messages from the scanned slice, or `target` when provided. */
  readonly filtered: Message[] | undefined;
  /** Number of hidden model-switch notices within the scanned slice. */
  readonly hiddenCount: number;
  /**
   * Absolute index into the full `messages` array of the last hidden notice in
   * the scanned slice, or `-1` when `hiddenCount === 0`.
   */
  readonly lastHiddenIndex: number;
}

/**
 * Scans `messages[start..end)` and omits hidden model-switch notices.
 *
 * Without `target`, `filtered` stays `undefined` until the first hidden notice
 * is seen (so a clean slice allocates nothing) and is a new visible array
 * afterwards. With `target`, visible messages are appended directly into
 * `target`, which is also returned as `filtered`.
 *
 * `hiddenCount` and `filtered` are scoped to `[start, end)`. `lastHiddenIndex`
 * is an absolute index into `messages` (or `-1` when `hiddenCount === 0`).
 */
export function filterHiddenModelSwitchSlice(
  messages: readonly Message[],
  start = 0,
  end = messages.length,
  target?: Message[],
): HiddenModelSwitchScan {
  let hiddenCount = 0;
  let lastHiddenIndex = -1;
  let filtered = target;
  for (let i = start; i < end; i += 1) {
    const message = messages[i]!;
    if (isModelSwitchMessage(message)) {
      hiddenCount += 1;
      lastHiddenIndex = i;
      filtered ??= messages.slice(start, i);
    } else if (filtered) {
      filtered.push(message);
    }
  }
  return { filtered, hiddenCount, lastHiddenIndex };
}

/**
 * Returns `messages` with model-switch notices omitted. May return the input
 * array directly when nothing is filtered; callers must treat it as read-only.
 */
export function filterModelSwitchMessages(
  messages: readonly Message[],
): Message[] {
  return (
    filterHiddenModelSwitchSlice(messages).filtered ?? (messages as Message[])
  );
}
