/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import type { ChatRecord } from '../services/chatRecordingService.js';
import {
  LocalManagedSessionAuthority,
  readManagedSessionLog,
} from './managed-session-authority.js';
import {
  MANAGED_MESSAGE_BODY_ENTRY_BYTES,
  ManagedMessageBodyCache,
  ManagedSessionMessageProjection,
  ManagedSessionProjectionLimitError,
  projectManagedSessionTitleInfo,
  readManagedSessionRecords,
  resolveManagedMessageBodyCacheBytes,
} from './managed-session-message-projection.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import { ManagedSessionRecordSink } from './managed-session-record-sink.js';
import type { ManagedSessionResourceStore } from './managed-session-storage.js';
import { managedSessionResourceRoot } from '../utils/sessionStorageUtils.js';
import {
  assertManagedSessionDurableRef,
  MANAGED_SESSION_LIMITS,
  managedSessionEventsDigest,
  ManagedSessionRecordError,
  parseManagedSessionEvent,
  type ManagedSessionDurableRef,
} from './managed-session-records.js';

const DIGEST = 'e'.repeat(64);
const sessionId = '550e8400-e29b-41d4-a716-446655440000';
const sessionKey = { tenantId: 't1', workspaceId: 'w1', sessionId };
const HOLDS = {
  class: 'harness',
  activation: { activationId: 'act-1', epoch: 1 },
} as const;

const temporaryDirectories = new Set<string>();

afterEach(async () => {
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

function command(operation: string, commandId: string) {
  return { operation, commandId, sessionKey, contentDigest: DIGEST };
}

interface Harness {
  authority: LocalManagedSessionAuthority;
  projection: ManagedSessionMessageProjection;
  store: LocalManagedSessionResourceStore;
  transcriptPath: string;
  runtimeBaseDir: string;
  close(): Promise<void>;
}

async function createHarness(): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-managed-proj-'));
  temporaryDirectories.add(root);
  const projectRoot = path.join(root, 'project');
  const runtimeBaseDir = path.join(root, 'runtime');
  await fs.mkdir(projectRoot, { recursive: true });
  await fs.mkdir(runtimeBaseDir, { recursive: true });
  const transcriptPath = path.join(
    new Storage(projectRoot, runtimeBaseDir).getProjectDir(),
    'chats',
    `${sessionId}.jsonl`,
  );
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });

  const store = LocalManagedSessionResourceStore.create({
    runtimeBaseDir,
    sessionKey,
  });
  const lease = await LocalManagedSessionAuthority.acquireWriter({
    runtimeBaseDir,
    sessionId,
    transcriptPath,
  });
  const authority = await LocalManagedSessionAuthority.open({
    journal: LocalJsonlManagedSessionJournalStore.fromLease(lease, sessionKey),
    sessionKey,
    cwd: projectRoot,
    version: 'test',
    resources: store,
    create: {
      definitionRef: await store.publish(
        'managed-session-definition',
        Buffer.from('{}'),
      ),
      rootSnapshotRef: await store.publish(
        'managed-session-root-snapshot',
        Buffer.from('{}'),
      ),
      createdBy: 'daemon',
    },
  });
  await authority.appendExecution(
    command('claimActivation', 'cmd-act-1'),
    [
      {
        v: 1,
        sequence: 1,
        eventId: 'evt-act-1',
        sessionKey,
        kind: 'activation.changed',
        occurredAt: 1,
        payload: {
          activationId: 'act-1',
          epoch: 1,
          workerId: 'worker-1',
          subject: {
            type: 'activation',
            scopeId: 'act-1',
            activationId: 'act-1',
            epoch: 1,
          },
          phase: 'active',
          leaseDurationMs: 60_000,
          expiresAt: 2,
          installRef: await store.publish('managed-test', Buffer.from('test')),
          boundaryRef: null,
        },
      },
    ],
    { class: 'coordinator' },
  );

  return {
    authority,
    projection: new ManagedSessionMessageProjection(authority, store),
    store,
    transcriptPath,
    runtimeBaseDir,
    close: () => authority.close(),
  };
}

/** Deliberately varied: a plain turn, model metadata, and a system subtype. */
const records: ChatRecord[] = [
  {
    uuid: 'rec-user-1',
    parentUuid: null,
    sessionId,
    timestamp: '2026-09-01T10:00:00.000Z',
    type: 'user',
    cwd: '/workspace',
    version: '1.2.3',
    message: { role: 'user', parts: [{ text: 'summarise the design docs' }] },
  },
  {
    uuid: 'rec-assistant-1',
    parentUuid: 'rec-user-1',
    sessionId,
    timestamp: '2026-09-01T10:00:05.000Z',
    type: 'assistant',
    cwd: '/workspace',
    version: '1.2.3',
    model: 'qwen3-coder-plus',
    contextWindowSize: 262144,
    usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 45 },
    message: { role: 'model', parts: [{ text: 'Here is the summary.' }] },
  },
  {
    uuid: 'rec-system-1',
    parentUuid: 'rec-assistant-1',
    sessionId,
    timestamp: '2026-09-01T10:00:06.000Z',
    type: 'system',
    subtype: 'slash_command',
    cwd: '/workspace',
    version: '1.2.3',
  },
] as ChatRecord[];

function historicalCheckpoint(
  harness: Harness,
  stateRef: ManagedSessionDurableRef,
  id = 'branch-1',
  previous: string | null = null,
) {
  return parseManagedSessionEvent({
    v: 1,
    sequence: harness.authority.committedSequence + 1,
    eventId: `checkpoint:${id}`,
    sessionKey,
    kind: 'checkpoint.committed',
    occurredAt: 1,
    subject: { type: 'activation', scopeId: 'act-1', ...HOLDS.activation },
    payload: {
      checkpointId: id,
      coveredSequence: harness.authority.committedSequence,
      previousCheckpointId: previous,
      stateRef,
      boundary: null,
    },
  });
}

const branchRecord: ChatRecord = {
  ...records[2],
  uuid: 'branch-1',
  subtype: 'branch_checkpoint',
  systemPayload: {
    v: 1,
    startExclusiveRecordUuid: null,
    assistantRecordUuid: records[1].uuid,
  },
};

describe('managed session message projection', () => {
  it('projects a fixed committed cut without reading later missing messages', async () => {
    const harness = await createHarness();
    try {
      const sink = new ManagedSessionRecordSink(
        harness.authority,
        harness.store,
        () => HOLDS,
      );
      await sink.write(records[0]);
      const cut = harness.authority.committedSequence;
      await sink.write(records[1]);
      const latest = harness.authority
        .eventsInSequenceRange(cut + 1, harness.authority.committedSequence)
        .find((event) => event.kind === 'message.committed')!;
      const missing = latest.payload[
        'contentRef'
      ] as unknown as ManagedSessionDurableRef;
      const read = harness.store.read.bind(harness.store);
      vi.spyOn(harness.store, 'read').mockImplementation((reference) =>
        reference.resourceId === missing.resourceId
          ? Promise.reject(new Error('later message unavailable'))
          : read(reference),
      );
      await expect(sink.project(cut)).resolves.toEqual([records[0]]);
      await expect(sink.project()).rejects.toThrow('later message unavailable');
    } finally {
      await harness.close();
    }
  });

  it('assigns the message sequence after earlier queued commits', async () => {
    const harness = await createHarness();
    const publish = harness.store.publish.bind(harness.store);
    let releaseCheckpoint!: () => void;
    const checkpointReleased = new Promise<void>((resolve) => {
      releaseCheckpoint = resolve;
    });
    let checkpointPublishStarted!: () => void;
    const checkpointPublishing = new Promise<void>((resolve) => {
      checkpointPublishStarted = resolve;
    });
    vi.spyOn(harness.store, 'publish').mockImplementation(
      async (kind, body) => {
        if (kind === 'managed-checkpoint') {
          checkpointPublishStarted();
          await checkpointReleased;
        }
        return publish(kind, body);
      },
    );
    const appendEvent = vi.spyOn(harness.authority, 'appendExecutionEvent');

    try {
      const checkpoint = harness.authority.commitCheckpoint(
        command('commitCheckpoint', 'queued-checkpoint'),
        { state: Buffer.from('checkpoint'), boundary: null },
        HOLDS,
      );
      await checkpointPublishing;
      const message = harness.projection.commit(
        command('commitMessage', 'queued-message'),
        { record: records[0] },
        HOLDS,
      );
      await vi.waitFor(() => expect(appendEvent).toHaveBeenCalledOnce());

      releaseCheckpoint();
      await expect(Promise.all([checkpoint, message])).resolves.toHaveLength(2);
      expect(harness.authority.committedSequence).toBe(3);
      await expect(harness.projection.project()).resolves.toEqual([records[0]]);
    } finally {
      releaseCheckpoint();
      await harness.close();
    }
  });

  it('assigns an activation transition after earlier queued commits', async () => {
    const harness = await createHarness();
    const publish = harness.store.publish.bind(harness.store);
    let releaseCheckpoint!: () => void;
    const checkpointReleased = new Promise<void>((resolve) => {
      releaseCheckpoint = resolve;
    });
    let checkpointPublishStarted!: () => void;
    const checkpointPublishing = new Promise<void>((resolve) => {
      checkpointPublishStarted = resolve;
    });
    let boundaryPublished!: () => void;
    const boundaryPublishing = new Promise<void>((resolve) => {
      boundaryPublished = resolve;
    });
    vi.spyOn(harness.store, 'publish').mockImplementation(
      async (kind, body) => {
        if (kind === 'managed-checkpoint') {
          checkpointPublishStarted();
          await checkpointReleased;
        }
        const result = await publish(kind, body);
        if (kind === 'managed-activation-boundary') boundaryPublished();
        return result;
      },
    );
    const appendEvent = vi.spyOn(harness.authority, 'appendExecutionEvent');

    try {
      const checkpoint = harness.authority.commitCheckpoint(
        command('commitCheckpoint', 'queued-checkpoint'),
        { state: Buffer.from('checkpoint'), boundary: null },
        HOLDS,
      );
      await checkpointPublishing;
      const message = harness.projection.commit(
        command('commitMessage', 'queued-message'),
        { record: records[0] },
        HOLDS,
      );
      await vi.waitFor(() => expect(appendEvent).toHaveBeenCalledOnce());
      const release = harness.authority.releaseActivation();
      // The release queues its commit synchronously once its boundary body is
      // published; a macrotask turn drains that microtask chain.
      await boundaryPublishing;
      await new Promise((resolve) => {
        setImmediate(resolve);
      });

      releaseCheckpoint();
      await expect(
        Promise.all([checkpoint, message, release]),
      ).resolves.toHaveLength(3);
      expect(
        harness.authority
          .readEvents()
          .map((event) => [event.sequence, event.kind]),
      ).toEqual([
        [1, 'activation.changed'],
        [2, 'checkpoint.committed'],
        [3, 'message.committed'],
        [4, 'activation.changed'],
      ]);
    } finally {
      releaseCheckpoint();
      await harness.close();
    }
  });

  it.each([
    [
      'JSON',
      Buffer.from(JSON.stringify({ continuation: { phase: 'before_model' } })),
    ],
    ['opaque bytes', Buffer.from([0, 255, 1, 2])],
  ])(
    'does not project a %s Harness checkpoint as a ChatRecord',
    async (_label, state) => {
      const harness = await createHarness();
      try {
        await harness.projection.commit(
          command('commitMessage', 'cmd-msg-0'),
          { record: records[0] },
          HOLDS,
        );
        await harness.authority.commitCheckpoint(
          command('commitCheckpoint', 'cmd-checkpoint'),
          { state, boundary: null },
          HOLDS,
        );
        await expect(
          readManagedSessionRecords({
            transcriptPath: harness.transcriptPath,
            runtimeBaseDir: harness.runtimeBaseDir,
            sessionKey,
          }),
        ).resolves.toEqual([records[0]]);
        expect(await harness.authority.readCheckpointState()).toEqual(state);
      } finally {
        await harness.close();
      }
    },
  );

  it('stops projecting Managed bodies once the caller byte budget is exceeded', async () => {
    const harness = await createHarness();
    try {
      const third = {
        ...records[0],
        uuid: 'rec-user-2',
        parentUuid: records[1].uuid,
      } as ChatRecord;
      for (const [index, record] of [records[0], records[1], third].entries()) {
        await harness.projection.commit(
          command('commitMessage', `cmd-budget-${index}`),
          { record },
          HOLDS,
        );
      }
      const firstBytes = Buffer.byteLength(JSON.stringify(records[0]), 'utf8');
      const totalBytes =
        Buffer.byteLength(JSON.stringify(records[0]), 'utf8') +
        Buffer.byteLength(JSON.stringify(records[1]), 'utf8') +
        Buffer.byteLength(JSON.stringify(third), 'utf8');
      let caught: unknown;
      try {
        await readManagedSessionRecords({
          transcriptPath: harness.transcriptPath,
          runtimeBaseDir: harness.runtimeBaseDir,
          sessionKey,
          maxBodyBytes: firstBytes + 1,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ManagedSessionProjectionLimitError);
      const error = caught as ManagedSessionProjectionLimitError;
      expect(error.maxBytes).toBe(firstBytes + 1);
      expect(error.measuredBytes).toBeGreaterThan(firstBytes);
      expect(error.measuredBytes).toBeLessThan(totalBytes);
    } finally {
      await harness.close();
    }
  });

  it('rejects an invalid timestamp in a durable reader-facing record', async () => {
    const harness = await createHarness();
    // The writer fence and the cold reader share one acceptance predicate, so
    // the commit is refused before the log can carry the record.
    const before = harness.authority.committedSequence;
    await expect(
      harness.projection.commit(
        command('commitMessage', 'invalid-timestamp'),
        {
          record: {
            ...records[0],
            timestamp: 'not-a-timestamp',
          },
        },
        HOLDS,
      ),
    ).rejects.toThrow(/invalid reader-facing record/);
    expect(harness.authority.committedSequence).toBe(before);
    await harness.close();

    // A log a writer from before that fence could have left is still refused
    // at read time: the event is spliced into the committed log directly.
    const contentRef = await harness.store.publish(
      'managed-message',
      Buffer.from(
        JSON.stringify({ ...records[0], timestamp: 'not-a-timestamp' }),
        'utf8',
      ),
    );
    const scan = await readManagedSessionLog({
      transcriptPath: harness.transcriptPath,
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionKey,
    });
    const event = parseManagedSessionEvent({
      v: 1,
      sequence: scan.committed + 1,
      eventId: 'message:invalid-timestamp',
      sessionKey,
      kind: 'message.committed',
      occurredAt: 1,
      subject: {
        type: 'activation',
        scopeId: 'act-1',
        activationId: 'act-1',
        epoch: 1,
      },
      payload: {
        messageId: 'rec-user-1',
        role: 'user',
        contentRef,
        parentMessageId: null,
      },
    });
    const marker = {
      transactionId: 'invalid-timestamp',
      commandId: 'invalid-timestamp',
      operation: 'commitMessage',
      contentDigest: DIGEST,
      firstSequence: event.sequence,
      lastSequence: event.sequence,
      eventCount: 1,
      eventsDigest: managedSessionEventsDigest([event]),
      previousCommitDigest: scan.lastMarkerDigest,
    };
    await fs.appendFile(
      harness.transcriptPath,
      [
        JSON.stringify({
          subtype: 'managed_session_event_v1',
          managedSession: event,
        }),
        JSON.stringify({
          subtype: 'managed_session_commit_v1',
          managedSession: marker,
        }),
      ].join('\n') + '\n',
    );

    await expect(
      readManagedSessionRecords({
        transcriptPath: harness.transcriptPath,
        runtimeBaseDir: harness.runtimeBaseDir,
        sessionKey,
      }),
    ).rejects.toThrow(
      /invalid reader-facing record: Ignored an invalid transcript record timestamp\. \(message\.committed event message:invalid-timestamp ref\)/,
    );
  });

  it('refuses a stored domain envelope whose record body is null', async () => {
    const harness = await createHarness();
    await harness.close();

    // A hand-composed envelope spliced into the committed log: the cold
    // reader must refuse it with the typed record error, not an untyped
    // TypeError from reading `record` off null.
    const recordRef = await harness.store.publish(
      'managed-file_history',
      Buffer.from('null', 'utf8'),
    );
    const scan = await readManagedSessionLog({
      transcriptPath: harness.transcriptPath,
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionKey,
    });
    const event = parseManagedSessionEvent({
      v: 1,
      sequence: scan.committed + 1,
      eventId: 'domain:file_history:null-record',
      sessionKey,
      kind: 'domain.committed',
      occurredAt: 1,
      subject: {
        type: 'activation',
        scopeId: 'act-1',
        activationId: 'act-1',
        epoch: 1,
      },
      payload: {
        domain: 'file_history',
        version: 1,
        operationId: 'cmd-domain-null-record',
        recordRef,
      },
    });
    const marker = {
      transactionId: 'null-record',
      commandId: 'null-record',
      operation: 'commitDomainRecord',
      contentDigest: DIGEST,
      firstSequence: event.sequence,
      lastSequence: event.sequence,
      eventCount: 1,
      eventsDigest: managedSessionEventsDigest([event]),
      previousCommitDigest: scan.lastMarkerDigest,
    };
    await fs.appendFile(
      harness.transcriptPath,
      [
        JSON.stringify({
          subtype: 'managed_session_event_v1',
          managedSession: event,
        }),
        JSON.stringify({
          subtype: 'managed_session_commit_v1',
          managedSession: marker,
        }),
      ].join('\n') + '\n',
    );

    await expect(
      readManagedSessionRecords({
        transcriptPath: harness.transcriptPath,
        runtimeBaseDir: harness.runtimeBaseDir,
        sessionKey,
      }),
    ).rejects.toThrow(/invalid reader-facing record/);
  });

  it('projects a committed compaction summary back to the reader', async () => {
    const harness = await createHarness();
    try {
      await harness.projection.commit(
        command('commitMessage', 'cmd-msg-pre-compaction'),
        { record: records[0] },
        HOLDS,
      );
      // The summary body is the whole record, the way the record sink
      // publishes it; the reader-facing list projects it back verbatim.
      const summary = {
        uuid: 'rec-compaction-1',
        parentUuid: null,
        sessionId,
        timestamp: '2026-09-01T10:01:00.000Z',
        type: 'system',
        subtype: 'chat_compression',
        cwd: '/workspace',
        version: '1.2.3',
        systemPayload: {
          compressedHistory: [
            { role: 'user', parts: [{ text: 'summarise the design docs' }] },
          ],
        },
      } as ChatRecord;
      const summaryRef = await harness.store.publish(
        'managed-compaction-summary',
        Buffer.from(JSON.stringify(summary), 'utf8'),
      );
      await harness.authority.appendExecutionEvent(
        command('compactContext', 'cmd-compact-1'),
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'compaction:rec-compaction-1',
          sessionKey,
          kind: 'context.compacted',
          occurredAt: 1,
          subject: {
            type: 'activation',
            scopeId: 'act-1',
            activationId: 'act-1',
            epoch: 1,
          },
          payload: {
            compactionId: 'rec-compaction-1',
            fromSequence: 1,
            toSequence: sequence - 1,
            summaryRef,
            replacedMessageIds: ['rec-user-1'],
            tokenCountsRef: null,
          },
        }),
        HOLDS,
      );
      await expect(
        readManagedSessionRecords({
          transcriptPath: harness.transcriptPath,
          runtimeBaseDir: harness.runtimeBaseDir,
          sessionKey,
        }),
      ).resolves.toEqual([records[0], summary]);
    } finally {
      await harness.close();
    }
  });

  it('rejects a turn.settled with a null resultRef as a typed record error', async () => {
    const harness = await createHarness();
    await harness.close();
    // The writer refuses this event, so it is spliced into the committed log
    // the way a writer from before that fence could have left it.
    const scan = await readManagedSessionLog({
      transcriptPath: harness.transcriptPath,
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionKey,
    });
    const event = parseManagedSessionEvent({
      v: 1,
      sequence: scan.committed + 1,
      eventId: 'turn:null-result',
      sessionKey,
      kind: 'turn.settled',
      occurredAt: 1,
      subject: {
        type: 'activation',
        scopeId: 'act-1',
        activationId: 'act-1',
        epoch: 1,
      },
      payload: {
        turnId: 'turn-1',
        outcome: 'completed',
        stopReason: null,
        resultRef: null,
        usageRef: null,
        pendingOwnersRef: null,
      },
    });
    const marker = {
      transactionId: 'null-result',
      commandId: 'null-result',
      operation: 'settleTurn',
      contentDigest: DIGEST,
      firstSequence: event.sequence,
      lastSequence: event.sequence,
      eventCount: 1,
      eventsDigest: managedSessionEventsDigest([event]),
      previousCommitDigest: scan.lastMarkerDigest,
    };
    await fs.appendFile(
      harness.transcriptPath,
      [
        JSON.stringify({
          subtype: 'managed_session_event_v1',
          managedSession: event,
        }),
        JSON.stringify({
          subtype: 'managed_session_commit_v1',
          managedSession: marker,
        }),
      ].join('\n') + '\n',
    );

    const read = readManagedSessionRecords({
      transcriptPath: harness.transcriptPath,
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionKey,
    });
    await expect(read).rejects.toBeInstanceOf(ManagedSessionRecordError);
    await expect(read).rejects.toThrow(/turn\.settled event turn:null-result/);
  });

  it('projects the latest durable session title for cold restore', async () => {
    const harness = await createHarness();
    try {
      await harness.authority.commitDomainRecord(
        command('renameSession', 'title-1'),
        {
          domain: 'session_metadata',
          content: { title: 'First title', titleSource: 'auto' },
        },
        { class: 'trusted_entry' },
      );
      await harness.authority.commitDomainRecord(
        command('renameSession', 'title-2'),
        {
          domain: 'session_metadata',
          content: { title: 'Restored title', titleSource: 'manual' },
        },
        { class: 'trusted_entry' },
      );
    } finally {
      await harness.close();
    }
    const scan = await readManagedSessionLog({
      transcriptPath: harness.transcriptPath,
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionKey,
    });

    await expect(
      projectManagedSessionTitleInfo({ scan, resources: harness.store }),
    ).resolves.toEqual({ title: 'Restored title', source: 'manual' });
  });

  it('keeps the hot projection deliberately narrower than the reader-facing list', async () => {
    const harness = await createHarness();
    const turnResult = {
      ...records[0],
      uuid: 'rec-turn-1',
      type: 'system',
      subtype: 'turn_result',
      systemPayload: {
        promptId: 'turn-1',
        state: 'completed',
        stopReason: 'end_turn',
      },
    } as ChatRecord;
    const fileHistory = {
      ...records[0],
      uuid: 'rec-history-1',
      type: 'system',
      subtype: 'file_history_snapshot',
      systemPayload: { snapshots: [] },
    } as unknown as ChatRecord;
    const user = records[0]!;
    const sink = new ManagedSessionRecordSink(
      harness.authority,
      harness.store,
      () => HOLDS,
    );
    try {
      await sink.write(user);
      await sink.write(turnResult);
      await sink.write(fileHistory);

      // The hot projection presents turn results and domain records as
      // events, not message content; the reader-facing list materializes
      // them for a reader. The width distinction is documented at both
      // projection sites.
      await expect(sink.project()).resolves.toEqual([user]);
    } finally {
      await harness.close();
    }
    await expect(
      readManagedSessionRecords({
        transcriptPath: harness.transcriptPath,
        runtimeBaseDir: harness.runtimeBaseDir,
        sessionKey,
      }),
    ).resolves.toEqual([user, turnResult, fileHistory]);
  });

  it.each(['none', 'before', 'after', 'both'] as const)(
    'reads historical branches, retries and resumes the state chain (state position: %s)',
    async (position) => {
      const withState = position !== 'none';
      const harness = await createHarness();
      const branch = branchRecord;
      const state = Buffer.from('Harness state');
      let checkpointId: string | undefined;
      try {
        for (const record of records.slice(0, 2)) {
          await harness.projection.commit(
            command('commitMessage', record.uuid),
            { record },
            HOLDS,
          );
        }
        if (position === 'before' || position === 'both') {
          const committed = await harness.authority.commitCheckpoint(
            command('commitCheckpoint', 'state-1'),
            { state, boundary: null },
            HOLDS,
          );
          checkpointId = committed.checkpoint.checkpointId;
        }
        const stateRef = await harness.store.publish(
          'managed-branch-checkpoint',
          Buffer.from(JSON.stringify(branch)),
        );
        await harness.authority.appendExecution(
          {
            ...command('commitBranchCheckpoint', `recorder:${branch.uuid}`),
            contentDigest: stateRef.digest,
          },
          [
            historicalCheckpoint(
              harness,
              stateRef,
              branch.uuid,
              checkpointId ?? null,
            ),
          ],
          HOLDS,
        );
        if (position === 'after' || position === 'both') {
          const stateAfter = await harness.store.publish(
            'managed-checkpoint',
            state,
          );
          checkpointId = 'state-after';
          await harness.authority.appendExecution(
            command('commitCheckpoint', checkpointId),
            [
              historicalCheckpoint(
                harness,
                stateAfter,
                checkpointId,
                branch.uuid,
              ),
            ],
            HOLDS,
          );
        }
        expect(harness.authority.latestCheckpoint?.checkpointId).toBe(
          checkpointId,
        );
        expect(await harness.projection.project()).toEqual([
          ...records.slice(0, 2),
          branch,
        ]);
      } finally {
        await harness.close();
      }
      const before = await fs.readFile(harness.transcriptPath);
      await expect(
        readManagedSessionRecords({
          transcriptPath: harness.transcriptPath,
          runtimeBaseDir: harness.runtimeBaseDir,
          sessionKey,
        }),
      ).resolves.toEqual([...records.slice(0, 2), branch]);
      const lease = await LocalManagedSessionAuthority.acquireWriter({
        runtimeBaseDir: harness.runtimeBaseDir,
        sessionId,
        transcriptPath: harness.transcriptPath,
      });
      const reopened = await LocalManagedSessionAuthority.open({
        journal: LocalJsonlManagedSessionJournalStore.fromLease(
          lease,
          sessionKey,
        ),
        sessionKey,
        cwd: '/workspace',
        version: 'test',
        resources: harness.store,
      });
      try {
        expect(reopened.latestCheckpoint?.checkpointId).toBe(checkpointId);
        expect(reopened.restoreBasis()).toBe(
          withState ? 'checkpoint' : 'blocked',
        );
        expect(await reopened.readCheckpointState()).toEqual(
          withState ? state : undefined,
        );
        const afterOpen = await fs.readFile(harness.transcriptPath);
        expect(afterOpen.includes('managed_session_snapshot_base_v1')).toBe(
          true,
        );
        expect(afterOpen.equals(before)).toBe(false);
        const sink = new ManagedSessionRecordSink(
          reopened,
          harness.store,
          () => HOLDS,
        );
        await sink.write(branch);
        expect(await fs.readFile(harness.transcriptPath)).toEqual(afterOpen);
        await expect(
          sink.write({ ...branch, parentUuid: 'changed' }),
        ).rejects.toThrow(/different content/);
        const next = await reopened.commitCheckpoint(
          command('commitCheckpoint', 'next-state'),
          { state: Buffer.from('next'), boundary: null },
          HOLDS,
        );
        expect(next.checkpoint.previousCheckpointId).toBe(checkpointId ?? null);
        const newBranch = { ...branch, uuid: 'branch-new' };
        await sink.write(newBranch);
        const afterBranch = await fs.readFile(harness.transcriptPath);
        await sink.write(newBranch);
        expect(await fs.readFile(harness.transcriptPath)).toEqual(afterBranch);
        expect(reopened.latestCheckpoint).toEqual(next.checkpoint);
        const last = await reopened.commitCheckpoint(
          command('commitCheckpoint', 'last-state'),
          { state: Buffer.from('last'), boundary: null },
          HOLDS,
        );
        expect(last.checkpoint.previousCheckpointId).toBe(
          next.checkpoint.checkpointId,
        );
        expect(
          await readManagedSessionRecords({
            transcriptPath: harness.transcriptPath,
            runtimeBaseDir: harness.runtimeBaseDir,
            sessionKey,
          }),
        ).toEqual([...records.slice(0, 2), branch, newBranch]);
      } finally {
        await reopened.close();
      }
    },
  );

  it.each([
    ['wrong record ID', JSON.stringify({ ...branchRecord, uuid: 'other' })],
    ['wrong session', JSON.stringify({ ...branchRecord, sessionId: 'other' })],
    ['wrong type', JSON.stringify({ ...branchRecord, type: 'assistant' })],
    [
      'wrong subtype',
      JSON.stringify({ ...branchRecord, subtype: 'slash_command' }),
    ],
    [
      'missing parent',
      JSON.stringify({ ...branchRecord, parentUuid: undefined }),
    ],
    [
      'invalid payload',
      JSON.stringify({ ...branchRecord, systemPayload: { v: 2 } }),
    ],
    [
      'duplicate JSON key',
      JSON.stringify(branchRecord).replace('"v":1', '"v":2,"v":1'),
    ],
    ['invalid JSON', 'not a record'],
  ])(
    'rejects %s before appending and permits a corrected retry',
    async (_name, body) => {
      const harness = await createHarness();
      try {
        const ref = await harness.store.publish(
          'managed-branch-checkpoint',
          Buffer.from(body),
        );
        const event = historicalCheckpoint(harness, ref);
        const before = await fs.readFile(harness.transcriptPath);
        const cmd = command('commitBranchCheckpoint', 'retryable');
        await expect(
          harness.authority.appendExecution(cmd, [event], HOLDS),
        ).rejects.toThrow();
        expect(await fs.readFile(harness.transcriptPath)).toEqual(before);
        expect(harness.authority.latestCheckpoint).toBeUndefined();
        expect(harness.authority.restoreBasis()).toBe('initial');
        const valid = await harness.store.publish(
          'managed-branch-checkpoint',
          Buffer.from(JSON.stringify(branchRecord)),
        );
        await harness.authority.appendExecution(
          cmd,
          [historicalCheckpoint(harness, valid)],
          HOLDS,
        );
        expect(harness.authority.restoreBasis()).toBe('blocked');
        expect(await harness.projection.project()).toEqual([branchRecord]);
      } finally {
        await harness.close();
      }
    },
  );

  it.each([
    'kind',
    'version',
    'coverage',
    'dangling predecessor',
    'self predecessor',
    'boundary',
  ] as const)(
    'rejects an invalid checkpoint %s before committing',
    async (invalid) => {
      const harness = await createHarness();
      try {
        let ref = await harness.store.publish(
          'managed-branch-checkpoint',
          Buffer.from(JSON.stringify(branchRecord)),
        );
        if (invalid === 'kind') ref = { ...ref, kind: 'managed-other' };
        if (invalid === 'version') ref = { ...ref, schemaVersion: 2 };
        const event = historicalCheckpoint(harness, ref);
        const payload = {
          ...event.payload,
          ...(invalid === 'coverage'
            ? { coveredSequence: event.sequence }
            : {}),
          ...(invalid === 'dangling predecessor'
            ? { previousCheckpointId: 'missing' }
            : {}),
          ...(invalid === 'self predecessor'
            ? { previousCheckpointId: 'branch-1' }
            : {}),
          ...(invalid === 'boundary' ? { boundary: 'turn_settled' } : {}),
        };
        const before = await fs.readFile(harness.transcriptPath);
        await expect(
          harness.authority.appendExecution(
            command('commitBranchCheckpoint', 'invalid'),
            [{ ...event, payload }],
            HOLDS,
          ),
        ).rejects.toThrow();
        expect(await fs.readFile(harness.transcriptPath)).toEqual(before);
        expect(harness.authority.latestCheckpoint).toBeUndefined();
      } finally {
        await harness.close();
      }
    },
  );

  it.each(['digest', 'length', 'missing'])(
    'rejects a historical branch resource with %s damage on cold reads and reopen',
    async (damage) => {
      const harness = await createHarness();
      const bytes = Buffer.from(JSON.stringify(branchRecord));
      const ref = await harness.store.publish(
        'managed-branch-checkpoint',
        bytes,
      );
      await harness.authority.appendExecution(
        command('commitCheckpoint', 'committed'),
        [historicalCheckpoint(harness, ref)],
        HOLDS,
      );
      await harness.close();
      const resourcePath = path.join(
        harness.store.sessionRoot,
        ref.kind,
        ref.resourceId,
      );
      if (damage === 'missing') {
        await fs.unlink(resourcePath);
      } else {
        await fs.writeFile(
          resourcePath,
          Buffer.alloc(damage === 'length' ? 0 : bytes.length),
        );
      }
      const error =
        damage === 'digest'
          ? /digest/
          : damage === 'length'
            ? /on disk where/
            : /not present/;
      const before = await fs.readFile(harness.transcriptPath);
      await expect(
        readManagedSessionRecords({
          transcriptPath: harness.transcriptPath,
          runtimeBaseDir: harness.runtimeBaseDir,
          sessionKey,
        }),
      ).rejects.toThrow(error);
      const lease = await LocalManagedSessionAuthority.acquireWriter({
        runtimeBaseDir: harness.runtimeBaseDir,
        sessionId,
        transcriptPath: harness.transcriptPath,
      });
      try {
        await expect(
          LocalManagedSessionAuthority.open({
            journal: LocalJsonlManagedSessionJournalStore.fromLease(
              lease,
              sessionKey,
            ),
            sessionKey,
            cwd: '/workspace',
            version: 'test',
            resources: harness.store,
          }),
        ).rejects.toThrow(error);
        expect(await fs.readFile(harness.transcriptPath)).toEqual(before);
      } finally {
        await lease.release();
      }
    },
  );

  it('rejects coverage of the same transaction on both hot and cold paths', async () => {
    const harness = await createHarness();
    const stateRef = await harness.store.publish(
      'managed-checkpoint',
      Buffer.from('state'),
    );
    const contentRef = await harness.store.publish(
      'managed-message',
      Buffer.from(JSON.stringify(records[0])),
    );
    const checkpoint = historicalCheckpoint(harness, stateRef, 'state-1');
    const events = [
      parseManagedSessionEvent({
        ...checkpoint,
        eventId: 'message-1',
        kind: 'message.committed',
        payload: {
          messageId: records[0].uuid,
          role: 'user',
          contentRef,
          parentMessageId: null,
        },
      }),
      parseManagedSessionEvent({
        ...checkpoint,
        sequence: checkpoint.sequence + 1,
        payload: {
          ...checkpoint.payload,
          coveredSequence: checkpoint.sequence,
        },
      }),
    ];
    try {
      await expect(
        harness.authority.appendExecution(
          command('commitCheckpoint', 'bad-coverage'),
          events,
          HOLDS,
        ),
      ).rejects.toThrow(/coverage/);
    } finally {
      await harness.close();
    }
    const scan = await readManagedSessionLog({
      transcriptPath: harness.transcriptPath,
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionKey,
    });
    const marker = {
      transactionId: 'historical-batch',
      commandId: 'historical-batch',
      operation: 'commitCheckpoint',
      contentDigest: DIGEST,
      firstSequence: events[0].sequence,
      lastSequence: events[1].sequence,
      eventCount: events.length,
      eventsDigest: managedSessionEventsDigest(events),
      previousCommitDigest: scan.lastMarkerDigest,
    };
    await fs.appendFile(
      harness.transcriptPath,
      [
        ...events.map((event) =>
          JSON.stringify({
            subtype: 'managed_session_event_v1',
            managedSession: event,
          }),
        ),
        JSON.stringify({
          subtype: 'managed_session_commit_v1',
          managedSession: marker,
        }),
      ].join('\n') + '\n',
    );
    await expect(
      readManagedSessionRecords({
        transcriptPath: harness.transcriptPath,
        runtimeBaseDir: harness.runtimeBaseDir,
        sessionKey,
      }),
    ).rejects.toThrow(/not committed before its transaction/);
  });

  it.each([
    { label: 'input', record: records[0], basis: 'initial' },
    { label: 'assistant', record: records[1], basis: 'blocked' },
    { label: 'system input', record: records[2], basis: 'initial' },
    {
      label: 'tool result',
      record: { ...records[1], type: 'tool_result' } as ChatRecord,
      basis: 'blocked',
    },
  ])(
    'classifies $label without a checkpoint consistently on cold reopen',
    async ({ record, basis }) => {
      const harness = await createHarness();
      try {
        await harness.projection.commit(
          command('commitMessage', 'only-record'),
          { record },
          HOLDS,
        );
        expect(harness.authority.restoreBasis()).toBe(basis);
        expect(harness.authority.latestCheckpoint).toBeUndefined();
      } finally {
        await harness.close();
      }
      const lease = await LocalManagedSessionAuthority.acquireWriter({
        runtimeBaseDir: harness.runtimeBaseDir,
        sessionId,
        transcriptPath: harness.transcriptPath,
      });
      const reopened = await LocalManagedSessionAuthority.open({
        journal: LocalJsonlManagedSessionJournalStore.fromLease(
          lease,
          sessionKey,
        ),
        sessionKey,
        cwd: '/workspace',
        version: 'test',
        resources: harness.store,
      });
      try {
        expect(reopened.restoreBasis()).toBe(basis);
        expect(reopened.latestCheckpoint).toBeUndefined();
      } finally {
        await reopened.close();
      }
    },
  );

  it('round trips records through the authoritative log without losing detail', async () => {
    const harness = await createHarness();
    for (const [index, record] of records.entries()) {
      await harness.projection.commit(
        command('commitMessage', `cmd-msg-${index}`),
        { record },
        HOLDS,
      );
    }

    const projected = await harness.projection.project();
    expect(projected).toEqual(records);
    await harness.close();
  });

  it('commits a record past the inline limit as chunks and projects it whole', async () => {
    const harness = await createHarness();
    const big: ChatRecord = {
      ...records[1],
      uuid: 'rec-assistant-big',
      message: {
        role: 'model',
        parts: [{ text: '长回答'.repeat(40_000) }],
      },
    };
    await harness.projection.commit(
      command('commitMessage', 'cmd-msg-big'),
      { record: big },
      HOLDS,
    );

    const committed = harness.authority
      .readEvents({
        afterSequence: 0,
        limit: MANAGED_SESSION_LIMITS.maxReadEvents,
      })
      .find((event) => event.kind === 'message.committed');
    const contentRef = committed?.payload['contentRef'];
    expect(contentRef).toMatchObject({ kind: 'managed-message-chunks' });

    const projected = await harness.projection.project();
    expect(projected).toEqual([big]);
    await harness.close();

    // The cold read path reassembles the same record from the chunks.
    await expect(
      readManagedSessionRecords({
        transcriptPath: harness.transcriptPath,
        runtimeBaseDir: harness.runtimeBaseDir,
        sessionKey,
      }),
    ).resolves.toEqual([big]);
  });

  it('keeps no legacy copy of the projected records', async () => {
    const harness = await createHarness();
    await harness.projection.commit(
      command('commitMessage', 'cmd-msg-0'),
      { record: records[0] },
      HOLDS,
    );
    await harness.close();

    const subtypes = (await fs.readFile(harness.transcriptPath, 'utf8'))
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => (JSON.parse(line) as { subtype?: string }).subtype);

    /* The content lives only in the resource the event references, so no
       equivalent user/assistant record may sit beside it in the transcript. */
    expect(new Set(subtypes)).toEqual(
      new Set([
        'session_execution_engine',
        'managed_session_header_v1',
        'managed_session_event_v1',
        'managed_session_commit_v1',
      ]),
    );
  });

  it('survives a cold reopen', async () => {
    const harness = await createHarness();
    for (const [index, record] of records.entries()) {
      await harness.projection.commit(
        command('commitMessage', `cmd-msg-${index}`),
        { record },
        HOLDS,
      );
    }
    await harness.close();

    const lease = await LocalManagedSessionAuthority.acquireWriter({
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionId,
      transcriptPath: harness.transcriptPath,
    });
    const store = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: harness.runtimeBaseDir,
      sessionKey,
    });
    const reopened = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKey,
      ),
      sessionKey,
      cwd: '/workspace',
      version: 'test',
      resources: store,
    });
    const projected = await new ManagedSessionMessageProjection(
      reopened,
      store,
    ).project();
    expect(projected).toEqual(records);
    await reopened.close();
  });

  it('refuses a record with no uuid of its own', async () => {
    const harness = await createHarness();
    await expect(
      harness.projection.commit(
        command('commitMessage', 'cmd-msg-bad'),
        { record: { ...records[0], uuid: '' } as ChatRecord },
        HOLDS,
      ),
    ).rejects.toThrow(/must carry its own uuid/);
    await harness.close();
  });

  it('fails the projection when a content body is missing', async () => {
    const harness = await createHarness();
    await harness.projection.commit(
      command('commitMessage', 'cmd-msg-0'),
      { record: records[0] },
      HOLDS,
    );

    /* Dropping the record silently would present a short history as complete. */
    await fs.rm(
      path.join(
        managedSessionResourceRoot(harness.runtimeBaseDir, sessionId),
        'managed-message',
      ),
      { recursive: true, force: true },
    );
    await expect(harness.projection.project()).rejects.toThrow(
      /is not present for session/,
    );
    await harness.close();
  });
});

describe('managed message body cache', () => {
  it('projects cold inline history in bounded batches and reuses it in model projection', async () => {
    const harness = await createHarness();
    const readMessageBodies = vi.fn(
      (refs: readonly ManagedSessionDurableRef[]) =>
        Promise.all(refs.map((ref) => harness.store.read(ref))),
    );
    const projection = new ManagedSessionMessageProjection(
      harness.authority,
      {
        publish: harness.store.publish.bind(harness.store),
        read: harness.store.read.bind(harness.store),
        readMessageBodies,
      },
      new ManagedMessageBodyCache(1024 * 1024),
    );
    const history = Array.from({ length: 35 }, (_, index) => ({
      ...records[0]!,
      uuid: `batch-${index}`,
      parentUuid: index === 0 ? null : `batch-${index - 1}`,
    }));
    try {
      for (const record of history) {
        await projection.commit(
          command('commitMessage', `commit-${record.uuid}`),
          { record },
          HOLDS,
        );
      }
      await expect(projection.project()).resolves.toEqual(history);
      expect(readMessageBodies.mock.calls.map(([refs]) => refs.length)).toEqual(
        [32, 3],
      );
      await expect(projection.projectModelRecords()).resolves.toEqual(history);
      expect(readMessageBodies).toHaveBeenCalledTimes(2);
    } finally {
      await harness.close();
    }
  });

  it('preserves journal order across checkpoints and chunked messages when batching', async () => {
    const harness = await createHarness();
    const readMessageBodies = vi.fn(
      (refs: readonly ManagedSessionDurableRef[]) =>
        Promise.all(refs.map((ref) => harness.store.read(ref))),
    );
    const projection = new ManagedSessionMessageProjection(
      harness.authority,
      {
        publish: harness.store.publish.bind(harness.store),
        read: harness.store.read.bind(harness.store),
        readMessageBodies,
      },
      new ManagedMessageBodyCache(4 * 1024 * 1024),
    );
    const inline = Array.from({ length: 6 }, (_, index) => ({
      ...records[0]!,
      uuid: `mixed-${index}`,
      parentUuid: index === 0 ? null : `mixed-${index - 1}`,
    }));
    const chunked: ChatRecord = {
      ...records[1]!,
      uuid: 'mixed-chunked',
      parentUuid: inline[4]!.uuid,
      message: { role: 'model', parts: [{ text: '长回答'.repeat(40_000) }] },
    };
    const tail: ChatRecord = {
      ...inline[5]!,
      parentUuid: chunked.uuid,
    };
    try {
      for (const record of inline.slice(0, 2)) {
        await projection.commit(
          command('commitMessage', `commit-${record.uuid}`),
          { record },
          HOLDS,
        );
      }
      const stateCheckpoint = await harness.authority.commitCheckpoint(
        command('commitCheckpoint', 'state-between-inline'),
        { state: Buffer.from('Harness state'), boundary: null },
        HOLDS,
      );
      await projection.commit(
        command('commitMessage', `commit-${inline[2]!.uuid}`),
        { record: inline[2]! },
        HOLDS,
      );
      const branchRef = await harness.store.publish(
        'managed-branch-checkpoint',
        Buffer.from(JSON.stringify(branchRecord)),
      );
      await harness.authority.appendExecution(
        {
          ...command('commitBranchCheckpoint', `recorder:${branchRecord.uuid}`),
          contentDigest: branchRef.digest,
        },
        [
          historicalCheckpoint(
            harness,
            branchRef,
            branchRecord.uuid,
            stateCheckpoint.checkpoint.checkpointId,
          ),
        ],
        HOLDS,
      );
      for (const record of [inline[3]!, inline[4]!, chunked, tail]) {
        await projection.commit(
          command('commitMessage', `commit-${record.uuid}`),
          { record },
          HOLDS,
        );
      }
      await expect(projection.project()).resolves.toEqual([
        inline[0],
        inline[1],
        inline[2],
        branchRecord,
        inline[3],
        inline[4],
        chunked,
        tail,
      ]);
      expect(readMessageBodies.mock.calls.map(([refs]) => refs.length)).toEqual(
        [3, 2, 1],
      );
    } finally {
      await harness.close();
    }
  });

  it('rebuilds commit order when a batch projection partially hits the body cache', async () => {
    const first = await createHarness();
    const second = await createHarness();
    const history = Array.from({ length: 5 }, (_, index) => ({
      ...records[0]!,
      uuid: `partial-${index}`,
      parentUuid: index === 0 ? null : `partial-${index - 1}`,
      message: { role: 'user', parts: [{ text: `msg-${index}` }] },
    }));
    const budget = history
      .slice(0, 4)
      .reduce(
        (sum, record) =>
          sum +
          Buffer.byteLength(JSON.stringify(record)) +
          MANAGED_MESSAGE_BODY_ENTRY_BYTES,
        0,
      );
    const sharedCache = new ManagedMessageBodyCache(budget, undefined, 0);
    const readMessageBodies = vi.fn(
      (refs: readonly ManagedSessionDurableRef[]) =>
        Promise.all(refs.map((ref) => first.store.read(ref))),
    );
    const firstProjection = new ManagedSessionMessageProjection(
      first.authority,
      {
        publish: first.store.publish.bind(first.store),
        read: first.store.read.bind(first.store),
        readMessageBodies,
      },
      sharedCache,
    );
    const secondProjection = new ManagedSessionMessageProjection(
      second.authority,
      second.store,
      sharedCache,
    );
    try {
      for (const record of history.slice(0, 4)) {
        await firstProjection.commit(
          command('commitMessage', `commit-${record.uuid}`),
          { record },
          HOLDS,
        );
      }
      await expect(firstProjection.project()).resolves.toEqual(
        history.slice(0, 4),
      );
      const firstRefs = readMessageBodies.mock.calls[0]![0];
      expect(firstRefs).toHaveLength(4);

      // Evict the oldest two entries of the first session while keeping the
      // newer two cached, then append a fifth record so misses sit on both
      // sides of cached hits.
      for (const index of [0, 1]) {
        const record: ChatRecord = {
          ...history[index]!,
          uuid: `evictor-${index}`,
          parentUuid: index === 0 ? null : `evictor-${index - 1}`,
        };
        await secondProjection.commit(
          command('commitMessage', `commit-evictor-${index}`),
          { record },
          HOLDS,
        );
      }
      await secondProjection.project();
      await firstProjection.commit(
        command('commitMessage', `commit-${history[4]!.uuid}`),
        { record: history[4]! },
        HOLDS,
      );

      readMessageBodies.mockClear();
      await expect(firstProjection.project()).resolves.toEqual(history);
      expect(readMessageBodies).toHaveBeenCalledTimes(1);
      const fifthRef = assertManagedSessionDurableRef(
        first.authority
          .eventsInSequenceRange(1, first.authority.committedSequence)
          .at(-1)!.payload['contentRef'],
        'fifth content',
      );
      expect(
        readMessageBodies.mock.calls[0]![0].map((ref) => ref.resourceId),
      ).toEqual([
        firstRefs[0]!.resourceId,
        firstRefs[1]!.resourceId,
        fifthRef.resourceId,
      ]);
    } finally {
      await first.close();
      await second.close();
    }
  });

  function messageReads(store: LocalManagedSessionResourceStore) {
    const read = vi.spyOn(store, 'read');
    return () =>
      read.mock.calls.filter(([ref]) => ref.kind.startsWith('managed-message'))
        .length;
  }

  it('reads each message body once across projections and Turns', async () => {
    const harness = await createHarness();
    const projection = new ManagedSessionMessageProjection(
      harness.authority,
      harness.store,
      new ManagedMessageBodyCache(1024 * 1024),
    );
    for (const [index, record] of records.slice(0, 2).entries()) {
      await projection.commit(
        command('commitMessage', `cmd-msg-${index}`),
        { record },
        HOLDS,
      );
    }
    const reads = messageReads(harness.store);

    await expect(projection.project()).resolves.toEqual(records.slice(0, 2));
    expect(reads()).toBe(2);
    await expect(projection.projectModelRecords()).resolves.toEqual(
      records.slice(0, 2),
    );
    await expect(projection.project()).resolves.toEqual(records.slice(0, 2));
    expect(reads()).toBe(2);

    // The next Turn's record is read once; the earlier ones stay cached.
    // (The commit itself also reads the body once to verify it.)
    await projection.commit(
      command('commitMessage', 'cmd-msg-2'),
      { record: records[2] },
      HOLDS,
    );
    const committed = reads();
    await expect(projection.project()).resolves.toEqual(records);
    await expect(projection.projectModelRecords()).resolves.toEqual(records);
    expect(reads() - committed).toBe(1);
    await harness.close();
  });

  it('returns a fresh record for every projection', async () => {
    const harness = await createHarness();
    const projection = new ManagedSessionMessageProjection(
      harness.authority,
      harness.store,
      new ManagedMessageBodyCache(1024 * 1024),
    );
    await projection.commit(
      command('commitMessage', 'cmd-msg-0'),
      { record: records[0] },
      HOLDS,
    );
    const [first] = await projection.project();
    (first as { cwd: string }).cwd = '/mutated';
    await expect(projection.project()).resolves.toEqual([records[0]]);
    await harness.close();
  });

  it('shares one cache between the projections of a process', async () => {
    const harness = await createHarness();
    const first = new ManagedSessionMessageProjection(
      harness.authority,
      harness.store,
    );
    for (const [index, record] of records.slice(0, 2).entries()) {
      await first.commit(
        command('commitMessage', `cmd-msg-${index}`),
        { record },
        HOLDS,
      );
    }
    const reads = messageReads(harness.store);
    await expect(first.project()).resolves.toEqual(records.slice(0, 2));
    expect(reads()).toBe(2);

    // A second projection over the same store object reads through the same
    // cache.
    const second = new ManagedSessionMessageProjection(
      harness.authority,
      harness.store,
    );
    await expect(second.project()).resolves.toEqual(records.slice(0, 2));
    expect(reads()).toBe(2);
    await harness.close();
  });

  it('serves a body it has read even after the store loses it', async () => {
    // A cached body is not read through the store again: deliberate, since
    // bodies are immutable, and documented on ManagedMessageBodyCache. Only a
    // body never read fails the projection when the store no longer has it.
    const harness = await createHarness();
    const warm = new ManagedSessionMessageProjection(
      harness.authority,
      harness.store,
      new ManagedMessageBodyCache(1024 * 1024),
    );
    await warm.commit(
      command('commitMessage', 'cmd-msg-0'),
      { record: records[0] },
      HOLDS,
    );
    await expect(warm.project()).resolves.toEqual([records[0]]);
    await fs.rm(
      path.join(
        managedSessionResourceRoot(harness.runtimeBaseDir, sessionId),
        'managed-message',
      ),
      { recursive: true, force: true },
    );

    await expect(warm.project()).resolves.toEqual([records[0]]);
    const cold = new ManagedSessionMessageProjection(
      harness.authority,
      harness.store,
      new ManagedMessageBodyCache(1024 * 1024),
    );
    await expect(cold.project()).rejects.toThrow(/is not present for session/);
    await harness.close();
  });

  it('caches a chunked record whole', async () => {
    const harness = await createHarness();
    const bodies = new ManagedMessageBodyCache(4 * 1024 * 1024);
    const projection = new ManagedSessionMessageProjection(
      harness.authority,
      harness.store,
      bodies,
    );
    const big: ChatRecord = {
      ...records[1],
      uuid: 'rec-assistant-big',
      message: { role: 'model', parts: [{ text: '长回答'.repeat(40_000) }] },
    };
    await projection.commit(
      command('commitMessage', 'cmd-msg-big'),
      { record: big },
      HOLDS,
    );
    const reads = messageReads(harness.store);
    await expect(projection.project()).resolves.toEqual([big]);
    const first = reads();
    expect(first).toBeGreaterThan(2);
    await expect(projection.project()).resolves.toEqual([big]);
    expect(reads()).toBe(first);
    // The bound counts the assembled body, not its much smaller manifest.
    expect(bodies.bytes).toBe(
      Buffer.byteLength(JSON.stringify(big)) + MANAGED_MESSAGE_BODY_ENTRY_BYTES,
    );
    await harness.close();
  });

  it('counts a chunked record by its assembled bytes against the bound', async () => {
    const harness = await createHarness();
    const bodies = new ManagedMessageBodyCache(64 * 1024);
    const projection = new ManagedSessionMessageProjection(
      harness.authority,
      harness.store,
      bodies,
    );
    const big: ChatRecord = {
      ...records[1],
      uuid: 'rec-assistant-big',
      message: { role: 'model', parts: [{ text: '长回答'.repeat(40_000) }] },
    };
    await projection.commit(
      command('commitMessage', 'cmd-msg-big'),
      { record: big },
      HOLDS,
    );
    const committed = harness.authority
      .readEvents({ afterSequence: 0, limit: 10 })
      .find((event) => event.kind === 'message.committed');
    const manifest = assertManagedSessionDurableRef(
      committed?.payload['contentRef'],
      'big record body',
    );
    expect(manifest.byteLength).toBeLessThan(64 * 1024);

    // Another store's body stays: the record is refused before it can make
    // room for itself.
    const other = fakeStore();
    await bodies.read(other, ref('other', 100));
    const kept = bodies.bytes;

    const reads = messageReads(harness.store);
    await expect(projection.project()).resolves.toEqual([big]);
    const first = reads();
    expect(bodies.bytes).toBe(kept);
    await expect(projection.project()).resolves.toEqual([big]);
    expect(reads()).toBe(2 * first);
    await bodies.read(other, ref('other', 100));
    expect(other.read).toHaveBeenCalledTimes(1);
    await harness.close();
  });

  function fakeStore(): ManagedSessionResourceStore & {
    read: ReturnType<typeof vi.fn>;
  } {
    return {
      read: vi.fn(async (ref: ManagedSessionDurableRef) =>
        Buffer.alloc(ref.byteLength, 'x'),
      ),
    } as unknown as ManagedSessionResourceStore & {
      read: ReturnType<typeof vi.fn>;
    };
  }

  function ref(
    resourceId: string,
    byteLength: number,
  ): ManagedSessionDurableRef {
    return {
      resourceId,
      kind: 'managed-message',
      schemaVersion: 1,
      byteLength,
      digest: DIGEST,
    };
  }

  async function pass(
    cache: ManagedMessageBodyCache,
    store: ManagedSessionResourceStore,
    ids: string[],
  ): Promise<void> {
    for (const id of ids) await cache.read(store, ref(id, 100));
  }

  it('makes room from the least recently read other stores', async () => {
    const cache = new ManagedMessageBodyCache(200, 0, 0);
    const a = fakeStore();
    const b = fakeStore();
    const c = fakeStore();
    await pass(cache, a, ['a']);
    await pass(cache, b, ['b']);
    await pass(cache, a, ['a']);
    expect(cache.bytes).toBe(200);

    // b was the least recently read store, so it is the one that left.
    await pass(cache, c, ['c']);
    expect(cache.bytes).toBe(200);
    await pass(cache, a, ['a']);
    await pass(cache, c, ['c']);
    expect(a.read).toHaveBeenCalledTimes(1);
    expect(c.read).toHaveBeenCalledTimes(1);
    await pass(cache, b, ['b']);
    expect(b.read).toHaveBeenCalledTimes(2);

    // A body larger than the bound is returned but never kept, and does not
    // push out the bodies that fit.
    await cache.read(c, ref('huge', 300));
    await cache.read(c, ref('huge', 300));
    expect(c.read).toHaveBeenCalledTimes(3);
    expect(cache.bytes).toBe(200);
  });

  it('keeps the first bodies of a store whose bodies exceed the bound', async () => {
    const cache = new ManagedMessageBodyCache(200, 0);
    const store = fakeStore();
    await pass(cache, store, ['a', 'b', 'c']);
    expect(store.read).toHaveBeenCalledTimes(3);
    expect(cache.bytes).toBe(200);

    // Every later projection hits the bodies kept first and reads only the
    // rest, instead of evicting each body just before it reaches it.
    for (let projection = 1; projection <= 3; projection++) {
      await pass(cache, store, ['a', 'b', 'c']);
      expect(store.read).toHaveBeenCalledTimes(3 + projection);
    }
  });

  it('re-reads only what another store displaced', async () => {
    const cache = new ManagedMessageBodyCache(300, 0, 0);
    const a = fakeStore();
    const b = fakeStore();
    await pass(cache, a, ['a1', 'a2', 'a3']);
    await pass(cache, b, ['b1']);
    expect(cache.bytes).toBe(300);

    // b took a's least recently read body; a takes it back from b, not from
    // the bodies it is about to read.
    await pass(cache, a, ['a1', 'a2', 'a3']);
    expect(a.read).toHaveBeenCalledTimes(4);
    expect(a.read.mock.calls.slice(3).map(([read]) => read.resourceId)).toEqual(
      ['a1'],
    );
    await pass(cache, a, ['a1', 'a2', 'a3']);
    expect(a.read).toHaveBeenCalledTimes(4);
    await pass(cache, b, ['b1']);
    expect(b.read).toHaveBeenCalledTimes(2);
    // Within a store the least recently read body leaves first: a1 again,
    // which a's last projection read before a2 and a3.
    await pass(cache, a, ['a1', 'a2', 'a3']);
    expect(a.read.mock.calls.slice(4).map(([read]) => read.resourceId)).toEqual(
      ['a1'],
    );
  });

  it('counts a body once when two reads of it start before either ends', async () => {
    const cache = new ManagedMessageBodyCache(1024, 0);
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = vi.fn(async (bodyRef: ManagedSessionDurableRef) => {
      await released;
      return Buffer.alloc(bodyRef.byteLength, 'x');
    });
    const store = { read } as unknown as ManagedSessionResourceStore;
    const reads = [
      cache.read(store, ref('same', 100)),
      cache.read(store, ref('same', 100)),
    ];
    release();
    await Promise.all(reads);
    const storeReads = read.mock.calls.length;
    expect(cache.bytes).toBe(100);
    await cache.read(store, ref('same', 100));
    expect(read).toHaveBeenCalledTimes(storeReads);
  });

  it('keeps the bodies of different stores apart', async () => {
    const cache = new ManagedMessageBodyCache(1024, 0);
    const first = fakeStore();
    const second = fakeStore();
    await cache.read(first, ref('same', 10));
    await cache.read(second, ref('same', 10));
    await cache.read(first, ref('same', 10));
    expect(first.read).toHaveBeenCalledTimes(1);
    expect(second.read).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Partial<ManagedSessionDurableRef>]>([
    ['resourceId', { resourceId: 'other' }],
    ['kind', { kind: 'managed-other' }],
    ['schemaVersion', { schemaVersion: 2 }],
    ['byteLength', { byteLength: 11 }],
    ['digest', { digest: 'f'.repeat(64) }],
  ])(
    'reads a body again when its ref has another %s',
    async (_field, change) => {
      const cache = new ManagedMessageBodyCache(1024, 0);
      const store = fakeStore();
      await cache.read(store, ref('same', 10));
      await cache.read(store, { ...ref('same', 10), ...change });
      expect(store.read).toHaveBeenCalledTimes(2);
    },
  );

  it('lets a store whose bodies exceed the bound use only free room', async () => {
    const cache = new ManagedMessageBodyCache(300, 0, 0);
    const big = fakeStore();
    const small = fakeStore();
    await pass(cache, big, ['b1', 'b2', 'b3', 'b4']);
    // small takes b1's room once and keeps it; big, which reads part of its
    // history from the store anyway, does not take it back.
    for (let round = 0; round < 3; round++) {
      await pass(cache, small, ['s1']);
      await pass(cache, big, ['b1', 'b2', 'b3', 'b4']);
    }
    expect(small.read).toHaveBeenCalledTimes(1);
    expect(big.read).toHaveBeenCalledTimes(4 + 3 * 2);
  });

  it('does not cap a store for one body larger than the bound', async () => {
    const cache = new ManagedMessageBodyCache(200, 0, 0);
    const a = fakeStore();
    const c = fakeStore();
    await pass(cache, a, ['a']);
    await cache.read(c, ref('huge', 300));
    await pass(cache, c, ['c1', 'c2']);
    await pass(cache, c, ['c1', 'c2']);
    expect(c.read).toHaveBeenCalledTimes(3);
    await pass(cache, a, ['a']);
    expect(a.read).toHaveBeenCalledTimes(2);
  });

  it('charges every entry a fixed overhead by default', async () => {
    const entry = 10 + MANAGED_MESSAGE_BODY_ENTRY_BYTES;
    const cache = new ManagedMessageBodyCache(2 * entry, undefined, 0);
    const stores = [fakeStore(), fakeStore(), fakeStore()];
    await cache.read(stores[0], ref('first', 10));
    expect(cache.bytes).toBe(entry);
    await cache.read(stores[1], ref('second', 10));
    await cache.read(stores[2], ref('third', 10));
    expect(cache.bytes).toBe(2 * entry);
    await cache.read(stores[0], ref('first', 10));
    expect(stores[0].read).toHaveBeenCalledTimes(2);
    expect(cache.bytes).toBe(2 * entry);
  });

  it('keeps a body sliced from a larger buffer in a buffer of its own', async () => {
    const cache = new ManagedMessageBodyCache(1024, 0);
    const pool = Buffer.alloc(8192, 'x');
    pool.write('head', 0);
    pool.write('mid', 16);
    const read = vi.fn(async (bodyRef: ManagedSessionDurableRef) =>
      bodyRef.resourceId === 'head'
        ? pool.subarray(0, bodyRef.byteLength)
        : pool.subarray(16, 16 + bodyRef.byteLength),
    );
    const store = { read } as unknown as ManagedSessionResourceStore;
    for (const [id, offset] of [
      ['head', 0],
      ['mid', 16],
    ] as const) {
      await cache.read(store, ref(id, 100));
      const hit = await cache.read(store, ref(id, 100));
      expect(hit.buffer.byteLength).toBe(100);
      expect(hit.equals(pool.subarray(offset, offset + 100))).toBe(true);
    }
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('releases the bodies of a store once the store is collected', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const entry = 100 + MANAGED_MESSAGE_BODY_ENTRY_BYTES;
    const cache = new ManagedMessageBodyCache(4 * entry);
    const live = fakeStore();
    await cache.read(live, ref('live', 100));
    await (async () => {
      const gone = {
        read: async (bodyRef: ManagedSessionDurableRef) =>
          Buffer.alloc(bodyRef.byteLength, 'x'),
      } as unknown as ManagedSessionResourceStore;
      await cache.read(gone, ref('gone', 100));
    })();
    expect(cache.bytes).toBe(2 * entry);
    for (let attempt = 0; attempt < 100 && cache.bytes > entry; attempt++) {
      gc();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(cache.bytes).toBe(entry);
    await cache.read(live, ref('live', 100));
    expect(live.read).toHaveBeenCalledTimes(1);
  });

  it('fills free room once a store has exceeded the bound', async () => {
    const cache = new ManagedMessageBodyCache(300, 0, 0);
    const store = fakeStore();
    const other = fakeStore();
    const history: Array<[string, number]> = [
      ['s1', 100],
      ['s2', 10],
      ['s3', 150],
      ['s4', 80],
    ];
    const project = async () => {
      for (const [id, size] of history) await cache.read(store, ref(id, size));
    };
    await project();
    // s4 did not fit beside the store's own 260 bytes.
    expect(cache.bytes).toBe(260);
    // other takes s1's room, which leaves 90 bytes free: room for s4 only.
    await cache.read(other, ref('w', 50));
    expect(cache.bytes).toBe(210);
    await project();
    expect(cache.bytes).toBe(290);
    const before = store.read.mock.calls.length;
    await project();
    expect(
      store.read.mock.calls.slice(before).map(([read]) => read.resourceId),
    ).toEqual(['s1']);
  });

  it('charges a store its entries with their overhead', async () => {
    const entry = 10 + MANAGED_MESSAGE_BODY_ENTRY_BYTES;
    // Room for one entry and the next body, not for two entries.
    const cache = new ManagedMessageBodyCache(2 * entry - 1);
    const store = fakeStore();
    await cache.read(store, ref('one', 10));
    await cache.read(store, ref('two', 10));
    await cache.read(store, ref('one', 10));
    expect(store.read).toHaveBeenCalledTimes(2);
    expect(cache.bytes).toBe(entry);
  });

  it('gives back a store its overhead when another store takes its room', async () => {
    const entry = 100 + MANAGED_MESSAGE_BODY_ENTRY_BYTES;
    const cache = new ManagedMessageBodyCache(3 * entry, undefined, 0);
    const a = fakeStore();
    const b = fakeStore();
    await pass(cache, a, ['a1', 'a2', 'a3']);
    await pass(cache, b, ['b1', 'b2', 'b3']);
    // a holds nothing now, so its whole history fits again.
    await pass(cache, a, ['a1', 'a2', 'a3']);
    await pass(cache, a, ['a1', 'a2', 'a3']);
    expect(a.read).toHaveBeenCalledTimes(6);
    expect(cache.bytes).toBe(3 * entry);
  });

  it('keeps a body whose charge reaches the bound exactly', async () => {
    const cache = new ManagedMessageBodyCache(300, 0, 0);
    const exact = fakeStore();
    await cache.read(exact, ref('exact', 300));
    await cache.read(exact, ref('exact', 300));
    expect(exact.read).toHaveBeenCalledTimes(1);
    expect(cache.bytes).toBe(300);

    // An oversized store fills free room up to the bound exactly.
    const big = fakeStore();
    const other = fakeStore();
    const capped = new ManagedMessageBodyCache(300, 0, 0);
    await capped.read(big, ref('b1', 200));
    await capped.read(big, ref('b2', 150));
    await capped.read(other, ref('w', 50));
    await capped.read(big, ref('b3', 50));
    expect(capped.bytes).toBe(300);
    await capped.read(big, ref('b3', 50));
    expect(big.read).toHaveBeenCalledTimes(3);
  });

  function handedOver(
    resourceId: string,
    text: string,
  ): { ref: ManagedSessionDurableRef; body: Buffer } {
    const body = Buffer.from(text);
    return {
      body,
      ref: {
        resourceId,
        kind: 'managed-message',
        schemaVersion: 1,
        byteLength: body.byteLength,
        digest: createHash('sha256').update(body).digest('hex'),
      },
    };
  }

  it('serves a handed-over body without reading it from the store', async () => {
    const cache = new ManagedMessageBodyCache(1024, 0);
    const store = fakeStore();
    const { ref: bodyRef, body } = handedOver('given', 'verified body');
    cache.remember(store, bodyRef, body);
    expect(cache.bytes).toBe(body.byteLength);
    await expect(cache.read(store, bodyRef)).resolves.toEqual(body);
    expect(store.read).not.toHaveBeenCalled();
  });

  it('keeps a handed-over body itself unless it is a slice', async () => {
    const cache = new ManagedMessageBodyCache(1024, 0);
    const store = fakeStore();
    const { ref: sliceRef } = handedOver('slice', 'verified body');
    const pool = Buffer.alloc(4096, 'x');
    pool.write('verified body', 100);
    cache.remember(
      store,
      sliceRef,
      pool.subarray(100, 100 + sliceRef.byteLength),
    );
    const copied = await cache.read(store, sliceRef);
    expect(copied.buffer.byteLength).toBe(sliceRef.byteLength);
    expect(copied).toEqual(Buffer.from('verified body'));
    const { ref: ownRef } = handedOver('own', 'another body');
    const own = Buffer.alloc(ownRef.byteLength);
    own.write('another body');
    expect(own.buffer.byteLength).toBe(own.byteLength);
    cache.remember(store, ownRef, own);
    expect(await cache.read(store, ownRef)).toBe(own);
    expect(store.read).not.toHaveBeenCalled();
  });

  it('keeps no handed-over body that does not match its ref', async () => {
    const cache = new ManagedMessageBodyCache(1024, 0);
    const store = fakeStore();
    const { ref: bodyRef, body } = handedOver('given', 'verified body');
    const refused: Array<[ManagedSessionDurableRef, Buffer]> = [
      // Another body of the same length.
      [bodyRef, Buffer.from('verified bodY')],
      // A shorter body.
      [bodyRef, body.subarray(1)],
      // A ref that claims another length for the same bytes.
      [{ ...bodyRef, byteLength: bodyRef.byteLength + 1 }, body],
      // A chunk manifest: its entry would be the assembled body.
      [{ ...bodyRef, kind: 'managed-message-chunks' }, body],
    ];
    for (const [given, bytes] of refused) cache.remember(store, given, bytes);
    expect(cache.bytes).toBe(0);
    await cache.read(store, bodyRef);
    expect(store.read).toHaveBeenCalledTimes(1);
  });

  it('holds handed-over bodies to the same bound as read ones', async () => {
    const cache = new ManagedMessageBodyCache(20, 0);
    const store = fakeStore();
    const fits = handedOver('fits', 'x'.repeat(12));
    const over = handedOver('over', 'y'.repeat(12));
    const alone = handedOver('alone', 'z'.repeat(21));
    cache.remember(store, fits.ref, fits.body);
    cache.remember(store, over.ref, over.body);
    cache.remember(store, alone.ref, alone.body);
    expect(cache.bytes).toBe(12);
    await cache.read(store, fits.ref);
    expect(store.read).not.toHaveBeenCalled();
    await cache.read(store, over.ref);
    await cache.read(store, alone.ref);
    expect(store.read).toHaveBeenCalledTimes(2);
  });

  it('lets a projection skip the bodies its caller already read', async () => {
    const harness = await createHarness();
    const writer = new ManagedSessionMessageProjection(
      harness.authority,
      harness.store,
      new ManagedMessageBodyCache(1024 * 1024),
    );
    for (const [index, record] of records.entries()) {
      await writer.commit(
        command('commitMessage', `cmd-msg-${index}`),
        { record },
        HOLDS,
      );
    }
    const contentRefs = harness.authority
      .readEvents({ afterSequence: 0, limit: 100 })
      .filter((event) => event.kind === 'message.committed')
      .map((event) =>
        assertManagedSessionDurableRef(
          event.payload['contentRef'],
          'content ref',
        ),
      );
    expect(contentRefs).toHaveLength(records.length);
    const projection = new ManagedSessionMessageProjection(
      harness.authority,
      harness.store,
      new ManagedMessageBodyCache(1024 * 1024),
    );
    const reads = messageReads(harness.store);
    for (const contentRef of contentRefs)
      projection.rememberBody(contentRef, await harness.store.read(contentRef));
    expect(reads()).toBe(records.length);
    await expect(projection.project()).resolves.toEqual(records);
    expect(reads()).toBe(records.length);
    await harness.close();
  });

  it('keeps a store to free room after other stores empty it', async () => {
    const cache = new ManagedMessageBodyCache(300, 0, 0);
    const big = fakeStore();
    const others = [fakeStore(), fakeStore(), fakeStore()];
    await pass(cache, big, ['b1', 'b2', 'b3', 'b4']);
    for (const [index, other] of others.entries()) {
      await pass(cache, other, [`o${index}`]);
    }
    // big holds nothing now, but it still takes no room from the others.
    await pass(cache, big, ['b1']);
    await pass(cache, others[0], ['o0']);
    expect(others[0].read).toHaveBeenCalledTimes(1);
    expect(big.read).toHaveBeenCalledTimes(5);
    expect(cache.bytes).toBe(300);
  });
});

describe('managed message body cache configuration', () => {
  it.each([
    [undefined, 256],
    ['512', 512],
    ['64', 64],
    ['0', 256],
    ['-1', 256],
    ['1.5', 256],
    ['9007199254740991', 256],
  ])('uses a %s environment value for a %i MiB budget', (value, mib) => {
    expect(resolveManagedMessageBodyCacheBytes(value)).toBe(mib * 1024 * 1024);
  });
});
