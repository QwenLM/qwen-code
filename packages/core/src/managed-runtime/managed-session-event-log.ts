/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// PROTOTYPE for a load test (docs/design/2026-12-22-hosted-resident-events.md,
// phase 2). Not meant to be merged. QWEN_PROTO_SEAL=1 turns it on.
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { ManagedSessionEvent } from './managed-session-records.js';

interface SealedBlock {
  readonly first: number;
  readonly last: number;
  readonly ids: Uint32Array;
  readonly data: Buffer;
}

const env = (name: string, fallback: number) =>
  Number(process.env[name] ?? fallback);

const SEAL = process.env['QWEN_PROTO_SEAL'] === '1';
const TRACE = process.env['QWEN_PROTO_TRACE'] === '1';

export const eventLogStats = {
  sealedBlocks: 0,
  sealedEvents: 0,
  sealedBytes: 0,
  decodedBlocks: 0,
  decodeMs: 0,
  sealMs: 0,
  sites: {} as Record<string, number>,
};
if (SEAL) {
  (globalThis as Record<string, unknown>)['__eventLogStats'] = eventLogStats;
  setInterval(() => {
    const { sites: _sites, ...totals } = eventLogStats;
    process.stderr.write(
      `[event-log] ${new Date().toISOString()} ${JSON.stringify(totals)}\n`,
    );
  }, 60_000).unref();
}

/** Payload fields a plain Turn reads from old events. */
const TURN_FIELDS: Partial<Record<string, readonly string[]>> = {
  'message.committed': ['contentRef', 'messageId'],
  'context.compacted': ['summaryRef'],
  'checkpoint.committed': [
    'stateRef',
    'checkpointId',
    'coveredSequence',
    'previousCheckpointId',
    'boundary',
  ],
  'input.accepted': ['inputId', 'turnId', 'source'],
  'turn.settled': ['turnId', 'outcome', 'stopReason'],
};

function hashId(id: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash = Math.imul(hash ^ id.charCodeAt(i), 0x01000193);
  }
  return hash >>> 0;
}

export class ManagedSessionEventLog {
  private readonly blocks: SealedBlock[] = [];
  /** What a Turn reads from sealed events, in sequence order. */
  private readonly summaries: ManagedSessionEvent[] = [];
  private tail: ManagedSessionEvent[] = [];
  private readonly tailIds = new Map<string, ManagedSessionEvent>();
  private readonly blockEvents = Math.max(1, env('QWEN_PROTO_BLOCK', 64));
  private readonly keepTail = env('QWEN_PROTO_TAIL', 64);
  private readonly enabled: boolean;

  constructor(
    private readonly restore: (
      event: ManagedSessionEvent,
    ) => ManagedSessionEvent,
    canSeal: boolean,
  ) {
    this.enabled = canSeal && SEAL;
  }

  push(event: ManagedSessionEvent): void {
    this.tail.push(event);
    this.tailIds.set(event.eventId, event);
  }

  /** Drops settled deltas, which are never sealed. */
  remove(events: readonly ManagedSessionEvent[]): void {
    const sequences = new Set(events.map((event) => event.sequence));
    let write = this.lowerBound(events[0]!.sequence);
    for (let read = write; read < this.tail.length; read++) {
      const event = this.tail[read]!;
      if (sequences.has(event.sequence)) this.tailIds.delete(event.eventId);
      else this.tail[write++] = event;
    }
    this.tail.length = write;
  }

  /** Seals whole blocks below `beforeSequence`, keeping the newest events. */
  seal(beforeSequence: number): void {
    if (!this.enabled) return;
    while (this.tail.length - this.keepTail >= this.blockEvents) {
      const events = this.tail.slice(0, this.blockEvents);
      const last = events.at(-1)!.sequence;
      if (last >= beforeSequence) return;
      const started = performance.now();
      const raw = Buffer.from(JSON.stringify(events), 'utf8');
      const data = Buffer.from(
        new Uint8Array(deflateRawSync(raw, { level: 1 })).buffer,
      );
      this.blocks.push({
        first: events[0]!.sequence,
        last,
        ids: Uint32Array.from(events, (event) => hashId(event.eventId)),
        data,
      });
      this.tail = this.tail.slice(this.blockEvents);
      for (const event of events) {
        this.tailIds.delete(event.eventId);
        const summary = this.summarize(event);
        if (summary !== undefined) this.summaries.push(summary);
      }
      eventLogStats.sealedBlocks++;
      eventLogStats.sealedEvents += events.length;
      eventLogStats.sealedBytes += data.length;
      eventLogStats.sealMs += performance.now() - started;
    }
  }

  range(from: number, to: number): ManagedSessionEvent[] {
    const live = this.tail.slice(
      this.lowerBound(from),
      this.lowerBound(to + 1),
    );
    if (this.blocks.length === 0 || from > this.blocks.at(-1)!.last)
      return live;
    const out: ManagedSessionEvent[] = [];
    for (const block of this.blocks) {
      if (block.last < from) continue;
      if (block.first > to) break;
      for (const event of this.decode(block)) {
        if (event.sequence >= from && event.sequence <= to) out.push(event);
      }
    }
    for (const event of live) out.push(event);
    return out;
  }

  all(): ManagedSessionEvent[] {
    return this.range(1, Number.MAX_SAFE_INTEGER);
  }

  /** Only the kinds in TURN_FIELDS and `hosted.cleanup` are complete here. */
  turnView(to: number): ManagedSessionEvent[] {
    const live = this.tail.slice(0, this.lowerBound(to + 1));
    if (this.summaries.length === 0) return live;
    const out: ManagedSessionEvent[] = [];
    for (const event of this.summaries) {
      if (event.sequence > to) return out;
      out.push(event);
    }
    for (const event of live) out.push(event);
    return out;
  }

  byId(eventId: string): ManagedSessionEvent | undefined {
    const live = this.tailIds.get(eventId);
    if (live !== undefined || this.blocks.length === 0) return live;
    const hash = hashId(eventId);
    for (const block of this.blocks) {
      if (!block.ids.includes(hash)) continue;
      const found = this.decode(block).find((e) => e.eventId === eventId);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  private lowerBound(sequence: number): number {
    let lo = 0;
    let hi = this.tail.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.tail[mid]!.sequence < sequence) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  private summarize(
    event: ManagedSessionEvent,
  ): ManagedSessionEvent | undefined {
    if (event.kind === 'hosted.cleanup') return event;
    const fields = TURN_FIELDS[event.kind];
    if (fields === undefined) return undefined;
    const payload: Record<string, unknown> = {};
    for (const field of fields) payload[field] = event.payload[field];
    return {
      sequence: event.sequence,
      sessionKey: event.sessionKey,
      kind: event.kind,
      payload,
    } as unknown as ManagedSessionEvent;
  }

  private decode(block: SealedBlock): ManagedSessionEvent[] {
    const started = performance.now();
    const events = (
      JSON.parse(
        inflateRawSync(block.data).toString('utf8'),
      ) as ManagedSessionEvent[]
    ).map(this.restore);
    eventLogStats.decodedBlocks++;
    eventLogStats.decodeMs += performance.now() - started;
    if (TRACE) {
      const site = (new Error().stack ?? '')
        .split('\n')
        .slice(3, 7)
        .map((line) => line.trim().split(' ')[1])
        .join(' < ');
      eventLogStats.sites[site] = (eventLogStats.sites[site] ?? 0) + 1;
    }
    return events;
  }
}
