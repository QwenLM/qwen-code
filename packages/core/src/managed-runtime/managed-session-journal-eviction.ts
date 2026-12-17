/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MANAGED_EXTENSION_RECORD_BODIES } from './managed-extension-projection.js';
import type {
  ManagedSessionDomain,
  ManagedSessionEvent,
} from './managed-session-records.js';
import type {
  ManagedSessionCommittedTransaction,
  ManagedSessionEvictionFacts,
  ManagedSessionJournalScan,
} from './managed-session-storage.js';

/** The ordinary receipts an authority keeps by default. */
export const MANAGED_SESSION_DEFAULT_MAX_ORDINARY_TRANSACTIONS = 64;

export interface ManagedSessionEvictionOptions {
  /** Drop the `message.delta` events of settled Turns and their transactions. */
  readonly evictDeltas: boolean;
  /** Bound ordinary transaction receipts to `maxOrdinaryTransactions`. */
  readonly evictOrdinaryTransactions: boolean;
  readonly maxOrdinaryTransactions: number;
}

export interface EvictedManagedSessionJournal {
  /** The retained events, in sequence order. */
  readonly events: ManagedSessionEvent[];
  /**
   * The retained receipts, in commit order: every extension transaction, the
   * single-event transactions of retained deltas, and the newest
   * `maxOrdinaryTransactions` other ordinary transactions. Keeping the delta
   * transactions apart from the bound means a later `turn.settled` that
   * evicts them leaves the newest ordinary receipts of the whole history.
   */
  readonly transactions: Map<string, ManagedSessionCommittedTransaction>;
  /** The keys of `transactions` that are extension transactions. */
  readonly extensionKeys: ReadonlySet<string>;
  /** The operation of each Stage H or replayed extension command. */
  readonly extensionCommandIdToOperation: ReadonlyMap<string, string>;
  readonly facts: ManagedSessionEvictionFacts;
}

/**
 * The authority's restore-time eviction of a journal scan. It merges the facts
 * an earlier eviction recorded on the scan, so evicting a recovery image plus
 * its tail retains what evicting the whole history would.
 */
export function evictManagedSessionJournal(
  scan: ManagedSessionJournalScan,
  options: ManagedSessionEvictionOptions,
): EvictedManagedSessionJournal {
  const prior = scan.evicted;
  const streamedDeltaFirstSequence = new Map(
    prior?.streamedDeltaFirstSequence ?? [],
  );
  const installedActivations = new Set(prior?.installedActivations ?? []);
  let latestEvictedDelta = prior?.latestEvictedDelta;
  let evictedDeltas = prior?.evictedDeltas ?? false;
  let evictedTransactions = prior?.evictedTransactions ?? false;
  const evictedDeltaSequences = new Set<number>();
  const retainedDeltaSequences = new Set<number>();
  let events = scan.events;

  if (options.evictDeltas) {
    const settledTurns = new Set<string>();
    for (const event of scan.events) {
      if (event.kind === 'turn.settled') {
        const turnId = event.payload['turnId'];
        if (typeof turnId === 'string') settledTurns.add(turnId);
      }
    }
    events = [];
    for (const event of scan.events) {
      if (event.kind === 'message.delta') {
        const messageId = event.payload['messageId'];
        if (
          typeof messageId === 'string' &&
          !streamedDeltaFirstSequence.has(messageId)
        ) {
          streamedDeltaFirstSequence.set(messageId, event.sequence);
        }
        const turnId = event.payload['turnId'];
        if (typeof turnId === 'string' && settledTurns.has(turnId)) {
          evictedDeltaSequences.add(event.sequence);
          if (
            latestEvictedDelta === undefined ||
            event.sequence > latestEvictedDelta.sequence
          ) {
            latestEvictedDelta = event;
          }
          continue;
        }
        retainedDeltaSequences.add(event.sequence);
      }
      events.push(event);
    }
    if (evictedDeltaSequences.size > 0) evictedDeltas = true;
  }

  const domainOrExtensionEventSequences = new Set<number>();
  const stageHOrReplayedEventSequences = new Set<number>();
  for (const event of events) {
    if (event.kind === 'operation.replayed') {
      domainOrExtensionEventSequences.add(event.sequence);
      stageHOrReplayedEventSequences.add(event.sequence);
    } else if (event.kind === 'domain.committed') {
      domainOrExtensionEventSequences.add(event.sequence);
      if (
        MANAGED_EXTENSION_RECORD_BODIES[
          event.payload['domain'] as ManagedSessionDomain
        ] !== undefined
      ) {
        stageHOrReplayedEventSequences.add(event.sequence);
      }
    }
  }

  const extensionKeys = new Set<string>();
  const extensionCommandIdToOperation = new Map<string, string>();
  const boundedOrdinaryKeys: string[] = [];
  const kept = new Set<string>();
  for (const [key, tx] of scan.transactions) {
    const { receipt } = tx;
    if (
      receipt.operation === 'installActivation' &&
      receipt.commandId.endsWith(':active')
    ) {
      installedActivations.add(receipt.commandId.slice(0, -':active'.length));
    }
    const singleEvent = receipt.firstSequence === receipt.lastSequence;
    if (singleEvent && evictedDeltaSequences.has(receipt.firstSequence)) {
      evictedTransactions = true;
      continue;
    }
    let isExtension = false;
    let isStageHOrReplayed = false;
    for (let seq = receipt.firstSequence; seq <= receipt.lastSequence; seq++) {
      if (domainOrExtensionEventSequences.has(seq)) isExtension = true;
      if (stageHOrReplayedEventSequences.has(seq)) isStageHOrReplayed = true;
    }
    kept.add(key);
    if (isExtension) {
      extensionKeys.add(key);
      if (
        isStageHOrReplayed &&
        !extensionCommandIdToOperation.has(receipt.commandId)
      ) {
        extensionCommandIdToOperation.set(receipt.commandId, receipt.operation);
      }
    } else if (
      !singleEvent ||
      !retainedDeltaSequences.has(receipt.firstSequence)
    ) {
      boundedOrdinaryKeys.push(key);
    }
  }
  if (
    options.evictOrdinaryTransactions &&
    boundedOrdinaryKeys.length > options.maxOrdinaryTransactions
  ) {
    const drop =
      boundedOrdinaryKeys.length - Math.max(0, options.maxOrdinaryTransactions);
    for (let index = 0; index < drop; index++) {
      kept.delete(boundedOrdinaryKeys[index]!);
    }
    evictedTransactions = true;
  }
  const transactions = new Map<string, ManagedSessionCommittedTransaction>();
  for (const [key, tx] of scan.transactions) {
    if (kept.has(key)) transactions.set(key, tx);
  }

  return {
    events,
    transactions,
    extensionKeys,
    extensionCommandIdToOperation,
    facts: {
      evictedDeltas,
      evictedTransactions,
      streamedDeltaFirstSequence,
      latestEvictedDelta,
      installedActivations,
    },
  };
}
