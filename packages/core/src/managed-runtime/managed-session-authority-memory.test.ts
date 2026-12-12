/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  LocalManagedSessionAuthority,
  ManagedRecentDeltaCache,
  ManagedSessionConflictError,
  type ManagedSessionCommand,
} from './managed-session-authority.js';
import {
  MANAGED_SESSION_COMMIT_SUBTYPE,
  MANAGED_SESSION_FORMAT_VERSION,
  MANAGED_SESSION_LIMITS,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionEvent,
  type ManagedSessionKey,
} from './managed-session-records.js';
import {
  ManagedSessionIdempotencyConflictError,
  managedSessionCommandKey,
  scanManagedSessionJournal,
  type ManagedSessionCommittedTransaction,
  type ManagedSessionJournalHandle,
  type ManagedSessionResourceStore,
} from './managed-session-storage.js';

const SESSION_KEY: ManagedSessionKey = {
  tenantId: 'tenant-mem',
  workspaceId: 'workspace-mem',
  sessionId: '550e8400-e29b-41d4-a716-446655440011',
};

function makeRef(kind: string, content: Buffer): ManagedSessionDurableRef {
  return {
    resourceId: `res_${randomUUID()}`,
    kind,
    schemaVersion: 1,
    byteLength: content.byteLength,
    digest: createHash('sha256').update(content).digest('hex'),
  };
}

function makeMemoryResourceStore(): ManagedSessionResourceStore & {
  putRef(kind: string, body: unknown): ManagedSessionDurableRef;
} {
  const blobs = new Map<string, Buffer>();
  return {
    async publish(kind: string, bytes: Buffer, resourceId?: string) {
      const id = resourceId ?? `res_${randomUUID()}`;
      blobs.set(id, Buffer.from(bytes));
      return {
        resourceId: id,
        kind,
        schemaVersion: 1,
        byteLength: bytes.byteLength,
        digest: createHash('sha256').update(bytes).digest('hex'),
      };
    },
    async read(ref: ManagedSessionDurableRef) {
      const bytes = blobs.get(ref.resourceId);
      if (!bytes) throw new Error(`missing resource ${ref.resourceId}`);
      return bytes;
    },
    putRef(kind: string, body: unknown) {
      const bytes = Buffer.from(JSON.stringify(body), 'utf8');
      const ref = makeRef(kind, bytes);
      blobs.set(ref.resourceId, bytes);
      return ref;
    },
  };
}

class InMemoryStoreJournalHandle implements ManagedSessionJournalHandle {
  readonly sessionKey: ManagedSessionKey;
  readonly lines: string[] = [];
  readonly readCommittedEventsSpy = vi.fn();
  readonly lookupTransactionSpy = vi.fn();
  writerSealed = false;
  overrideNextReadResult?: readonly ManagedSessionEvent[];

  constructor(
    sessionKey: ManagedSessionKey,
    private readonly capabilities: {
      readonly readCommittedEvents?: boolean;
      readonly lookupTransaction?: boolean;
    } = {},
  ) {
    this.sessionKey = sessionKey;
    if (capabilities.readCommittedEvents) {
      this.readCommittedEvents = async (options) => {
        this.readCommittedEventsSpy(options);
        if (this.overrideNextReadResult !== undefined) {
          const result = this.overrideNextReadResult;
          this.overrideNextReadResult = undefined;
          return result;
        }
        const scan = scanManagedSessionJournal(
          Buffer.from(this.lines.join('\n') + '\n', 'utf8'),
          this.sessionKey,
        );
        const after = options.afterSequence ?? 0;
        const limit = options.limit ?? MANAGED_SESSION_LIMITS.defaultReadEvents;
        return scan.events
          .filter((event) => event.sequence > after)
          .slice(0, limit);
      };
    }
    if (capabilities.lookupTransaction) {
      this.lookupTransaction = async (operation, commandId) => {
        this.lookupTransactionSpy(operation, commandId);
        const scan = scanManagedSessionJournal(
          Buffer.from(this.lines.join('\n') + '\n', 'utf8'),
          this.sessionKey,
        );
        return scan.transactions.get(
          managedSessionCommandKey(operation, commandId),
        );
      };
    }
  }

  readCommittedEvents?: (options: {
    readonly afterSequence?: number;
    readonly limit?: number;
  }) => Promise<readonly ManagedSessionEvent[]>;

  lookupTransaction?: (
    operation: string,
    commandId: string,
  ) => Promise<ManagedSessionCommittedTransaction | undefined>;

  async read(options?: { readonly maxBytes?: number }) {
    const bytes =
      this.lines.length === 0
        ? Buffer.alloc(0)
        : Buffer.from(this.lines.join('\n') + '\n', 'utf8');
    return scanManagedSessionJournal(bytes, this.sessionKey, options?.maxBytes);
  }

  async appendTransaction(records: readonly unknown[]): Promise<void> {
    if (this.capabilities.lookupTransaction) {
      const last = records.at(-1) as
        | {
            subtype?: string;
            managedSession?: { operation?: string; commandId?: string };
          }
        | undefined;
      if (
        last?.subtype === MANAGED_SESSION_COMMIT_SUBTYPE &&
        typeof last.managedSession?.operation === 'string' &&
        typeof last.managedSession?.commandId === 'string'
      ) {
        const scan = await this.read();
        const existing = scan.transactions.get(
          managedSessionCommandKey(
            last.managedSession.operation,
            last.managedSession.commandId,
          ),
        );
        if (existing !== undefined) {
          throw new ManagedSessionIdempotencyConflictError(
            new Error('managed_session_idempotency_conflict'),
          );
        }
      }
    }
    for (const record of records) {
      this.lines.push(JSON.stringify(record));
    }
  }

  async seal(): Promise<void> {
    this.writerSealed = true;
  }

  async abort(): Promise<void> {}
}

function digestOf(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function turnResultBody(sessionId: string, promptId: string) {
  return {
    uuid: randomUUID(),
    parentUuid: null,
    sessionId,
    timestamp: new Date().toISOString(),
    type: 'system',
    subtype: 'turn_result',
    cwd: '/workspace',
    version: '0.29.2',
    systemPayload: {
      promptId,
      state: 'completed',
      stopReason: 'end_turn',
      endedAt: Date.now(),
    },
  };
}

describe('LocalManagedSessionAuthority memory optimizations', () => {
  it('interns sessionKey and activation subjects on scan and live commits without caching turn subjects', async () => {
    const resources = makeMemoryResourceStore();
    const journal = new InMemoryStoreJournalHandle(SESSION_KEY);
    const authority = await LocalManagedSessionAuthority.open({
      journal,
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: '0.29.2',
      resources,
      create: {
        definitionRef: resources.putRef('managed-definition', { v: 1 }),
        rootSnapshotRef: resources.putRef('managed-snapshot', { v: 1 }),
        createdBy: 'test',
      },
    });
    const activation = await authority.installActivation({
      activationId: 'act-1',
      workerId: 'worker-1',
      leaseDurationMs: 60_000,
    });

    const inputRef = resources.putRef('managed-input', { text: 'hello' });
    const admissionRef = resources.putRef('managed-admission', {
      promptId: 'turn-1',
    });
    await authority.submitInput(
      {
        operation: 'submitInput',
        commandId: 'turn-1',
        sessionKey: SESSION_KEY,
        contentDigest: digestOf('turn-1'),
      },
      {
        inputId: 'turn-1',
        turnId: 'turn-1',
        source: 'hosted-harness',
        contentRef: inputRef,
        admissionRef,
        deadline: null,
        wakeReason: 'input',
      },
    );
    for (let i = 0; i < 3; i++) {
      await authority.appendExecutionEvent(
        {
          operation: 'assistantDelta',
          commandId: `cmd_delta_${i}`,
          sessionKey: SESSION_KEY,
          contentDigest: digestOf(`chunk-${i}`),
        },
        (sequence) => ({
          v: MANAGED_SESSION_FORMAT_VERSION,
          sequence,
          eventId: `cmd_delta_${i}`,
          sessionKey: { ...SESSION_KEY },
          kind: 'message.delta',
          occurredAt: Date.now(),
          subject: {
            type: 'activation',
            scopeId: activation.activationId,
            activationId: activation.activationId,
            epoch: activation.epoch,
          },
          payload: {
            messageId: 'msg-1',
            turnId: 'turn-1',
            role: 'assistant',
            text: `chunk-${i}`,
          },
        }),
        { class: 'harness', activation },
      );
    }

    const liveEvents = authority.eventsInSequenceRange(
      1,
      authority.committedSequence,
    );
    const liveDeltas = liveEvents.filter((e) => e.kind === 'message.delta');
    expect(liveDeltas).toHaveLength(3);
    expect(liveDeltas[0]!.sessionKey).toBe(SESSION_KEY);
    expect(liveDeltas[1]!.sessionKey).toBe(SESSION_KEY);
    expect(liveDeltas[0]!.subject).toBe(liveDeltas[1]!.subject);
    expect(liveDeltas[1]!.subject).toBe(liveDeltas[2]!.subject);

    // Reopen and verify scanned events also share sessionKey and activation subject
    const reopened = await LocalManagedSessionAuthority.open({
      journal,
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: '0.29.2',
      resources,
    });
    const scannedEvents = reopened.eventsInSequenceRange(
      1,
      reopened.committedSequence,
    );
    const scannedDeltas = scannedEvents.filter(
      (e) => e.kind === 'message.delta',
    );
    expect(scannedDeltas[0]!.sessionKey).toBe(SESSION_KEY);
    expect(scannedDeltas[1]!.sessionKey).toBe(SESSION_KEY);
    expect(scannedDeltas[0]!.subject).toBe(scannedDeltas[1]!.subject);
    expect(scannedDeltas[1]!.subject).toBe(scannedDeltas[2]!.subject);
  });

  it('evicts settled message.delta on live turn.settled, serves immediate tail from recent cache, falls back to store after cache eviction, and keeps unsettled deltas on cold reopen', async () => {
    const resources = makeMemoryResourceStore();
    const journal = new InMemoryStoreJournalHandle(SESSION_KEY, {
      readCommittedEvents: true,
      lookupTransaction: true,
    });
    const recentCache = new ManagedRecentDeltaCache(64 * 1024);
    const authority = await LocalManagedSessionAuthority.open({
      journal,
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: '0.29.2',
      resources,
      recentDeltaCache: recentCache,
      create: {
        definitionRef: resources.putRef('managed-definition', { v: 1 }),
        rootSnapshotRef: resources.putRef('managed-snapshot', { v: 1 }),
        createdBy: 'test',
      },
    });
    const activation = await authority.installActivation({
      activationId: 'act-delta',
      workerId: 'worker-1',
      leaseDurationMs: 60_000,
    });

    const addTurn = async (turnId: string, msgId: string, settle: boolean) => {
      await authority.submitInput(
        {
          operation: 'submitInput',
          commandId: turnId,
          sessionKey: SESSION_KEY,
          contentDigest: digestOf(turnId),
        },
        {
          inputId: turnId,
          turnId,
          source: 'hosted-harness',
          contentRef: resources.putRef('managed-input', { text: turnId }),
          admissionRef: resources.putRef('managed-admission', {
            promptId: turnId,
          }),
          deadline: null,
          wakeReason: 'input',
        },
      );
      for (let i = 0; i < 4; i++) {
        const cid = `delta_${turnId}_${i}`;
        await authority.appendExecutionEvent(
          {
            operation: 'assistantDelta',
            commandId: cid,
            sessionKey: SESSION_KEY,
            contentDigest: digestOf(cid),
          },
          (sequence) => ({
            v: MANAGED_SESSION_FORMAT_VERSION,
            sequence,
            eventId: cid,
            sessionKey: SESSION_KEY,
            kind: 'message.delta',
            occurredAt: Date.now(),
            subject: {
              type: 'activation',
              scopeId: activation.activationId,
              activationId: activation.activationId,
              epoch: activation.epoch,
            },
            payload: {
              messageId: msgId,
              turnId,
              role: 'assistant',
              text: `${turnId}-chunk-${i}`,
            },
          }),
          { class: 'harness', activation },
        );
      }
      if (settle) {
        const resultRef = resources.putRef(
          'managed-turn-result',
          turnResultBody(SESSION_KEY.sessionId, turnId),
        );
        await authority.appendExecutionEvent(
          {
            operation: 'settleTurn',
            commandId: `settle_${turnId}`,
            sessionKey: SESSION_KEY,
            contentDigest: digestOf(`settle_${turnId}`),
          },
          (sequence) => ({
            v: MANAGED_SESSION_FORMAT_VERSION,
            sequence,
            eventId: `turn:${turnId}`,
            sessionKey: SESSION_KEY,
            kind: 'turn.settled',
            occurredAt: Date.now(),
            subject: {
              type: 'activation',
              scopeId: activation.activationId,
              activationId: activation.activationId,
              epoch: activation.epoch,
            },
            payload: {
              turnId,
              outcome: 'completed',
              stopReason: 'end_turn',
              resultRef,
              usageRef: null,
              pendingOwnersRef: null,
            },
          }),
          { class: 'harness', activation },
        );
      }
    };

    // Turn 1 settles -> deltas should be evicted from eventsInSequenceRange
    await addTurn('turn-1', 'msg-1', true);
    const afterTurn1 = authority.eventsInSequenceRange(
      1,
      authority.committedSequence,
    );
    expect(afterTurn1.filter((e) => e.kind === 'message.delta')).toHaveLength(
      0,
    );
    expect(authority.hasSessionContent).toBe(true);
    expect(
      authority.streamedDeltaMessageIds(authority.committedSequence),
    ).toEqual(new Set(['msg-1']));
    expect(authority.streamedDeltaMessageIds(3)).toEqual(new Set());

    // Immediate contiguous read hits ManagedRecentDeltaCache with 0 Store calls
    const fullTurn1FromCache = await authority.readCommittedEvents({
      afterSequence: 0,
      limit: 50,
    });
    expect(fullTurn1FromCache).toHaveLength(authority.committedSequence);
    expect(
      fullTurn1FromCache.filter((e) => e.kind === 'message.delta'),
    ).toHaveLength(4);
    expect(fullTurn1FromCache.map((e) => e.sequence)).toEqual(
      Array.from({ length: authority.committedSequence }, (_, i) => i + 1),
    );
    expect(journal.readCommittedEventsSpy).not.toHaveBeenCalled();

    // Turn 2 remains unsettled -> its deltas MUST remain in eventsInSequenceRange
    await addTurn('turn-2', 'msg-2', false);
    const afterTurn2 = authority.eventsInSequenceRange(
      1,
      authority.committedSequence,
    );
    expect(afterTurn2.filter((e) => e.kind === 'message.delta')).toHaveLength(
      4,
    );
    expect(
      authority.streamedDeltaMessageIds(authority.committedSequence),
    ).toEqual(new Set(['msg-1', 'msg-2']));

    // Cold reopen with zero-byte cache: Turn 1 deltas stay evicted, Turn 2
    // unsettled deltas remain in eventsInSequenceRange (takeover retractOriginal),
    // and reading from cursor 0 falls back to Store cleanly.
    const reopened = await LocalManagedSessionAuthority.open({
      journal,
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: '0.29.2',
      resources,
      recentDeltaCache: new ManagedRecentDeltaCache(0),
    });
    const reopenedRetained = reopened.eventsInSequenceRange(
      1,
      reopened.committedSequence,
    );
    const reopenedDeltas = reopenedRetained.filter(
      (e) => e.kind === 'message.delta',
    );
    expect(reopenedDeltas).toHaveLength(4);
    expect(reopenedDeltas.every((e) => e.payload['turnId'] === 'turn-2')).toBe(
      true,
    );
    expect(
      reopened.streamedDeltaMessageIds(reopened.committedSequence),
    ).toEqual(new Set(['msg-1', 'msg-2']));

    // Reading Turn 2 tail hits memory directly without calling Store
    const turn2Start = reopenedDeltas[0]!.sequence - 1;
    const tailOnly = await reopened.readCommittedEvents({
      afterSequence: turn2Start,
      limit: 10,
    });
    expect(tailOnly.filter((e) => e.kind === 'message.delta')).toHaveLength(4);
    expect(journal.readCommittedEventsSpy).not.toHaveBeenCalled();

    // Reading from cursor 0 hits evicted Turn 1 deltas -> falls back to Store
    const fromZero = await reopened.readCommittedEvents({
      afterSequence: 0,
      limit: 100,
    });
    expect(journal.readCommittedEventsSpy).toHaveBeenCalledTimes(1);
    expect(fromZero).toHaveLength(reopened.committedSequence);
    expect(fromZero.map((e) => e.sequence)).toEqual(
      Array.from({ length: reopened.committedSequence }, (_, i) => i + 1),
    );

    // Fail closed if Store returns a truncated/gapped page
    journal.overrideNextReadResult = fromZero.slice(0, 2);
    await expect(
      reopened.readCommittedEvents({ afterSequence: 0, limit: 10 }),
    ).rejects.toThrow(ManagedSessionRecordError);
  });

  it('bounds ordinary transactions while keeping extension/activation indexes permanent and resolves evicted replays and conflicts via lookupTransaction without fencing', async () => {
    const resources = makeMemoryResourceStore();
    const journal = new InMemoryStoreJournalHandle(SESSION_KEY, {
      readCommittedEvents: true,
      lookupTransaction: true,
    });
    const authority = await LocalManagedSessionAuthority.open({
      journal,
      sessionKey: SESSION_KEY,
      cwd: '/workspace',
      version: '0.29.2',
      resources,
      maxOrdinaryTransactions: 2,
      create: {
        definitionRef: resources.putRef('managed-definition', { v: 1 }),
        rootSnapshotRef: resources.putRef('managed-snapshot', { v: 1 }),
        createdBy: 'test',
      },
    });
    const activation = await authority.installActivation({
      activationId: 'act-tx',
      workerId: 'worker-1',
      leaseDurationMs: 60_000,
    });

    // Commit a domain record (must never be evicted from extensionTransactions)
    const domainCmd: ManagedSessionCommand = {
      operation: 'setMetadata',
      commandId: 'meta-cmd-1',
      sessionKey: SESSION_KEY,
      contentDigest: digestOf('meta-1'),
    };
    const firstDomain = await authority.commitDomainRecord(
      domainCmd,
      { domain: 'session_metadata', content: { title: 'My Session' } },
      { class: 'trusted_entry' },
    );
    expect(firstDomain.receipt.replayed).toBe(false);

    // Commit 4 ordinary turns (exceeding maxOrdinaryTransactions: 2)
    const inputCmds: ManagedSessionCommand[] = [];
    for (let i = 1; i <= 4; i++) {
      const cmd: ManagedSessionCommand = {
        operation: 'submitInput',
        commandId: `prompt-${i}`,
        sessionKey: SESSION_KEY,
        contentDigest: digestOf(`prompt-${i}`),
      };
      inputCmds.push(cmd);
      await authority.submitInput(cmd, {
        inputId: `prompt-${i}`,
        turnId: `prompt-${i}`,
        source: 'hosted-harness',
        contentRef: resources.putRef('managed-input', { text: `p-${i}` }),
        admissionRef: resources.putRef('managed-admission', {
          promptId: `prompt-${i}`,
        }),
        deadline: null,
        wakeReason: 'input',
      });
    }

    // Activation install check survives ordinary transaction eviction
    expect(authority.hasInstalledActivation('act-tx')).toBe(true);

    // Domain record replay stays in-memory (0 lookupTransaction calls)
    const domainReplay = await authority.commitDomainRecord(
      domainCmd,
      { domain: 'session_metadata', content: { title: 'My Session' } },
      { class: 'trusted_entry' },
    );
    expect(domainReplay.receipt.replayed).toBe(true);
    expect(domainReplay.revision).toBe(firstDomain.revision);
    expect(journal.lookupTransactionSpy).not.toHaveBeenCalled();
    // Non-Stage-H domain.committed must not populate Stage H extension lookup
    expect(
      authority.committedExtensionOperationByCommandId(domainCmd.commandId),
    ).toBeUndefined();

    // Retry evicted ordinary submitInput WITH stale expectedSequence
    // -> resolves via lookupTransaction with replayed: true, without fencing!
    const replayedPrompt1 = await authority.submitInput(
      { ...inputCmds[0]!, expectedSequence: 1 },
      {
        inputId: 'prompt-1',
        turnId: 'prompt-1',
        source: 'hosted-harness',
        contentRef: resources.putRef('managed-input', { text: 'p-1' }),
        admissionRef: resources.putRef('managed-admission', {
          promptId: 'prompt-1',
        }),
        deadline: null,
        wakeReason: 'input',
      },
    );
    expect(replayedPrompt1.replayed).toBe(true);
    expect(replayedPrompt1.commandId).toBe('prompt-1');
    expect(replayedPrompt1.committedSequence).toBe(authority.committedSequence);
    expect(authority.writesStopped).toBe(false);
    expect(journal.lookupTransactionSpy).toHaveBeenCalledWith(
      'submitInput',
      'prompt-1',
    );

    // Retry evicted ordinary submitInput WITHOUT expectedSequence (hits eventIds pre-check)
    // -> resolves via lookupTransaction with replayed: true, without fencing!
    journal.lookupTransactionSpy.mockClear();
    const replayedPrompt2 = await authority.submitInput(inputCmds[1]!, {
      inputId: 'prompt-2',
      turnId: 'prompt-2',
      source: 'hosted-harness',
      contentRef: resources.putRef('managed-input', { text: 'p-2' }),
      admissionRef: resources.putRef('managed-admission', {
        promptId: 'prompt-2',
      }),
      deadline: null,
      wakeReason: 'input',
    });
    expect(replayedPrompt2.replayed).toBe(true);
    expect(replayedPrompt2.commandId).toBe('prompt-2');
    expect(authority.writesStopped).toBe(false);
    expect(journal.lookupTransactionSpy).toHaveBeenCalledWith(
      'submitInput',
      'prompt-2',
    );

    // Retry evicted ordinary command with DIFFERENT contentDigest and fresh eventId
    // -> hits Store ManagedSessionIdempotencyConflictError -> lookupTransaction
    // -> throws ManagedSessionConflictError WITHOUT fencing the writer!
    await expect(
      authority.appendExecutionEvent(
        {
          operation: 'submitInput',
          commandId: 'prompt-1',
          sessionKey: SESSION_KEY,
          contentDigest: digestOf('different-content'),
        },
        (sequence) => ({
          v: MANAGED_SESSION_FORMAT_VERSION,
          sequence,
          eventId: `fresh-event-${sequence}`,
          sessionKey: SESSION_KEY,
          kind: 'message.delta',
          occurredAt: Date.now(),
          subject: {
            type: 'activation',
            scopeId: activation.activationId,
            activationId: activation.activationId,
            epoch: activation.epoch,
          },
          payload: {
            messageId: 'msg-x',
            turnId: 'prompt-4',
            role: 'assistant',
            text: 'hi',
          },
        }),
        { class: 'harness', activation },
      ),
    ).rejects.toThrow(ManagedSessionConflictError);
    expect(authority.writesStopped).toBe(false);

    // Retry evicted settled assistantDelta (both tx AND eventId evicted!) with same contentDigest
    // -> hits Store ManagedSessionIdempotencyConflictError -> lookupTransaction -> replayed: true!
    const deltaCmdId = 'evicted_delta_cmd';
    const deltaReceipt = await authority.appendExecutionEvent(
      {
        operation: 'assistantDelta',
        commandId: deltaCmdId,
        sessionKey: SESSION_KEY,
        contentDigest: digestOf('delta-body'),
      },
      (sequence) => ({
        v: MANAGED_SESSION_FORMAT_VERSION,
        sequence,
        eventId: deltaCmdId,
        sessionKey: SESSION_KEY,
        kind: 'message.delta',
        occurredAt: Date.now(),
        subject: {
          type: 'activation',
          scopeId: activation.activationId,
          activationId: activation.activationId,
          epoch: activation.epoch,
        },
        payload: {
          messageId: 'msg-evict',
          turnId: 'prompt-4',
          role: 'assistant',
          text: 'delta-body',
        },
      }),
      { class: 'harness', activation },
    );
    await authority.appendExecutionEvent(
      {
        operation: 'settleTurn',
        commandId: 'settle_prompt-4',
        sessionKey: SESSION_KEY,
        contentDigest: digestOf('settle_prompt-4'),
      },
      (sequence) => ({
        v: MANAGED_SESSION_FORMAT_VERSION,
        sequence,
        eventId: 'turn:prompt-4',
        sessionKey: SESSION_KEY,
        kind: 'turn.settled',
        occurredAt: Date.now(),
        subject: {
          type: 'activation',
          scopeId: activation.activationId,
          activationId: activation.activationId,
          epoch: activation.epoch,
        },
        payload: {
          turnId: 'prompt-4',
          outcome: 'completed',
          stopReason: 'end_turn',
          resultRef: resources.putRef(
            'managed-turn-result',
            turnResultBody(SESSION_KEY.sessionId, 'prompt-4'),
          ),
          usageRef: null,
          pendingOwnersRef: null,
        },
      }),
      { class: 'harness', activation },
    );
    const replayedDelta = await authority.appendExecutionEvent(
      {
        operation: 'assistantDelta',
        commandId: deltaCmdId,
        sessionKey: SESSION_KEY,
        contentDigest: digestOf('delta-body'),
      },
      (sequence) => ({
        v: MANAGED_SESSION_FORMAT_VERSION,
        sequence,
        eventId: deltaCmdId,
        sessionKey: SESSION_KEY,
        kind: 'message.delta',
        occurredAt: Date.now(),
        subject: {
          type: 'activation',
          scopeId: activation.activationId,
          activationId: activation.activationId,
          epoch: activation.epoch,
        },
        payload: {
          messageId: 'msg-evict',
          turnId: 'prompt-4',
          role: 'assistant',
          text: 'delta-body',
        },
      }),
      { class: 'harness', activation },
    );
    expect(replayedDelta.replayed).toBe(true);
    expect(replayedDelta.firstSequence).toBe(deltaReceipt.firstSequence);
    expect(replayedDelta.transactionId).toBe(deltaReceipt.transactionId);
    expect(authority.writesStopped).toBe(false);

    // Subsequent fresh commit still works after all conflict/replay checks
    const nextPrompt = await authority.submitInput(
      {
        operation: 'submitInput',
        commandId: 'prompt-5',
        sessionKey: SESSION_KEY,
        contentDigest: digestOf('prompt-5'),
      },
      {
        inputId: 'prompt-5',
        turnId: 'prompt-5',
        source: 'hosted-harness',
        contentRef: resources.putRef('managed-input', { text: 'p-5' }),
        admissionRef: resources.putRef('managed-admission', {
          promptId: 'prompt-5',
        }),
        deadline: null,
        wakeReason: 'input',
      },
    );
    expect(nextPrompt.replayed).toBe(false);
  });
});
