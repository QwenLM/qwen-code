/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type {
  ManagedSessionEvent,
  ManagedSessionEventInterner,
  ManagedSessionEventKind,
  ManagedSessionJsonValue,
  ManagedSessionKey,
} from './managed-session-records.js';

/** The payload fields that every Turn reads from events of earlier Turns. */
const OUTLINE_FIELDS = {
  'input.accepted': ['inputId', 'turnId', 'source', 'notBefore'],
  'turn.settled': ['turnId', 'outcome', 'stopReason'],
  'message.committed': ['messageId', 'role', 'contentRef'],
  'context.compacted': ['summaryRef'],
  'checkpoint.committed': [
    'checkpointId',
    'coveredSequence',
    'previousCheckpointId',
    'stateRef',
    'boundary',
  ],
  'hosted.cleanup': ['cleanupId', 'state', 'descriptorRef'],
} as const satisfies Partial<
  Record<ManagedSessionEventKind, readonly string[]>
>;

/**
 * What stays readable of a compressed event without decoding it. The type
 * holds only the kinds and fields kept, so a reader that needs another one
 * does not compile and has to read the whole event instead.
 */
export type ManagedSessionEventOutline = {
  [K in keyof typeof OUTLINE_FIELDS]: {
    readonly sequence: number;
    readonly sessionKey: ManagedSessionKey;
    readonly kind: K;
    readonly payload: Readonly<
      Partial<
        Record<(typeof OUTLINE_FIELDS)[K][number], ManagedSessionJsonValue>
      >
    >;
  };
}[keyof typeof OUTLINE_FIELDS];

export function isOutlinedManagedSessionEvent(
  event: ManagedSessionEvent,
): event is ManagedSessionEvent & ManagedSessionEventOutline {
  return event.kind in OUTLINE_FIELDS;
}

/** A copy that holds only what the outline type names. */
export function outlineManagedSessionEvent({
  sequence,
  sessionKey,
  kind,
  payload,
}: ManagedSessionEventOutline): ManagedSessionEventOutline {
  const kept = OUTLINE_FIELDS[kind].map((field) => [
    field,
    (payload as ManagedSessionEvent['payload'])[field],
  ]);
  return {
    sequence,
    sessionKey,
    kind,
    payload: Object.fromEntries(kept),
  } as ManagedSessionEventOutline;
}

const BLOCK_EVENTS = 64;
/** The newest events a seal always leaves as objects. */
const TAIL_EVENTS = 64;

interface SealedBlock {
  readonly first: number;
  readonly last: number;
  /** A hash of each event ID, so a lookup decodes only a likely match. */
  readonly idHashes: Uint32Array;
  readonly data: Uint8Array;
}

/**
 * The committed events a Session holds, in sequence order. They are objects
 * until `seal` compresses the older ones; a read that reaches those decodes
 * them again, so every read returns complete events.
 */
export class ManagedSessionEventLog {
  private readonly blocks: SealedBlock[] = [];
  private tail: ManagedSessionEvent[] = [];
  private readonly tailIds = new Map<string, ManagedSessionEvent>();

  constructor(private readonly interner: ManagedSessionEventInterner) {}

  /** The last compressed sequence, or 0. */
  get sealedThrough(): number {
    return this.blocks.at(-1)?.last ?? 0;
  }

  push(event: ManagedSessionEvent): void {
    this.tail.push(event);
    this.tailIds.set(event.eventId, event);
  }

  /** Removes events that are not compressed. */
  remove(events: readonly ManagedSessionEvent[]): void {
    const removed = new Set(events.map((event) => event.sequence));
    for (const event of events) this.tailIds.delete(event.eventId);
    this.tail = this.tail.filter((event) => !removed.has(event.sequence));
  }

  /**
   * Compresses whole blocks of events below `beforeSequence`, and returns the
   * events it compressed.
   */
  seal(beforeSequence: number): ManagedSessionEvent[] {
    let end = 0;
    while (
      this.tail.length - end >= BLOCK_EVENTS + TAIL_EVENTS &&
      this.tail[end + BLOCK_EVENTS - 1]!.sequence < beforeSequence
    ) {
      const events = this.tail.slice(end, end + BLOCK_EVENTS);
      this.blocks.push({
        first: events[0]!.sequence,
        last: events.at(-1)!.sequence,
        idHashes: Uint32Array.from(events, (event) => hashId(event.eventId)),
        // zlib may answer with a view of a larger buffer; keep only the bytes.
        data: new Uint8Array(
          deflateRawSync(JSON.stringify(events), { level: 1 }),
        ),
      });
      for (const event of events) this.tailIds.delete(event.eventId);
      end += BLOCK_EVENTS;
    }
    const sealed = this.tail.slice(0, end);
    if (end > 0) this.tail = this.tail.slice(end);
    return sealed;
  }

  /** At most `limit` events from `from` through `to`. */
  range(from: number, to: number, limit = Infinity): ManagedSessionEvent[] {
    const events: ManagedSessionEvent[] = [];
    for (const block of this.blocks) {
      if (block.last < from) continue;
      if (block.first > to || events.length >= limit) break;
      for (const event of this.decode(block)) {
        if (event.sequence >= from && event.sequence <= to) events.push(event);
      }
    }
    const start = this.lowerBound(from);
    const end = Math.min(
      this.lowerBound(to + 1),
      start + Math.max(0, limit - events.length),
    );
    const live = this.tail.slice(start, end);
    if (events.length === 0) return live;
    for (const event of live) events.push(event);
    return events.length > limit ? events.slice(0, limit) : events;
  }

  /** Searches from the newest event, so it decodes no block older than the match. */
  findLast(
    matches: (event: ManagedSessionEvent) => boolean,
  ): ManagedSessionEvent | undefined {
    const live = this.tail.findLast(matches);
    if (live !== undefined) return live;
    for (let index = this.blocks.length - 1; index >= 0; index--) {
      const event = this.decode(this.blocks[index]!).findLast(matches);
      if (event !== undefined) return event;
    }
    return undefined;
  }

  byId(eventId: string): ManagedSessionEvent | undefined {
    const live = this.tailIds.get(eventId);
    if (live !== undefined || this.blocks.length === 0) return live;
    const hash = hashId(eventId);
    for (const block of this.blocks) {
      if (!block.idHashes.includes(hash)) continue;
      const event = this.decode(block).find(
        (candidate) => candidate.eventId === eventId,
      );
      if (event !== undefined) return event;
    }
    return undefined;
  }

  private lowerBound(sequence: number): number {
    let low = 0;
    let high = this.tail.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.tail[middle]!.sequence < sequence) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  private decode(block: SealedBlock): ManagedSessionEvent[] {
    const events = JSON.parse(
      inflateRawSync(block.data).toString('utf8'),
    ) as ManagedSessionEvent[];
    return events.map((event) => ({
      ...event,
      sessionKey: this.interner.sessionKey(event.sessionKey),
      ...(event.subject && { subject: this.interner.subject(event.subject) }),
    }));
  }
}

/** FNV-1a. */
function hashId(id: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < id.length; index++) {
    hash = Math.imul(hash ^ id.charCodeAt(index), 0x01000193);
  }
  return hash >>> 0;
}
