/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { SessionWriterLease } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { LoopType } from '@qwen-code/qwen-code-core/telemetry/types.js';
import {
  CHANNEL_CAPACITY_NOTICE,
  CHANNEL_TRUNCATION_NOTICE,
  MANAGED_CHANNEL_LIMITS,
  channelInputId,
  channelRouteId,
  encodeChannelReply,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-channel-operations.js';
import { pendingSessionInputs } from './hosted-wake-intake.js';
import {
  ChannelGenerationStaleError,
  HostedChannelSession,
  type ChannelSubmitInputParams,
} from './hosted-channel-session.js';
import type { HostedLoopStop } from './hosted-turn-tool-call-cap.js';

// The H5 gates are real: both domains are enabled and the email adapter is
// admitted, so this suite drives the hosted funnel with no enablement mock.
const sessionId = '550e8400-e29b-41d4-a716-446655440000';
const sessionKey = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  sessionId,
};

const temporaryDirectories = new Set<string>();

afterEach(async () => {
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

interface Harness {
  readonly runtimeBaseDir: string;
  readonly transcriptPath: string;
  readonly store: LocalManagedSessionResourceStore;
  readonly records: ChatRecord[];
  now: number;
}

async function createHarness(): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-hosted-channel-'));
  temporaryDirectories.add(root);
  const runtimeBaseDir = path.join(root, 'runtime');
  const transcriptPath = path.join(root, 'chats', `${sessionId}.jsonl`);
  await fs.mkdir(runtimeBaseDir, { recursive: true });
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  return {
    runtimeBaseDir,
    transcriptPath,
    store: LocalManagedSessionResourceStore.create({
      runtimeBaseDir,
      sessionKey,
    }),
    records: [],
    now: 1_000,
  };
}

async function withSession<T>(
  harness: Harness,
  run: (
    channels: HostedChannelSession,
    authority: LocalManagedSessionAuthority,
  ) => Promise<T>,
  options: { create?: boolean } = {},
): Promise<T> {
  const lease = await SessionWriterLease.acquire({
    runtimeBaseDir: harness.runtimeBaseDir,
    sessionId,
    transcriptPath: harness.transcriptPath,
  });
  try {
    const create =
      options.create === false
        ? undefined
        : {
            definitionRef: await harness.store.publish(
              'managed-definition',
              Buffer.from('{}', 'utf8'),
            ),
            rootSnapshotRef: await harness.store.publish(
              'managed-root',
              Buffer.from('{}', 'utf8'),
            ),
            createdBy: 'daemon',
          };
    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKey,
      ),
      sessionKey,
      cwd: '/workspace',
      version: 'test',
      resources: harness.store,
      now: () => harness.now,
      ...(create === undefined ? {} : { create }),
    });
    const channels = new HostedChannelSession(
      {
        authority,
        resources: harness.store,
        sink: {
          project: async () => [...harness.records],
          write: async (record: ChatRecord) => {
            harness.records.push(record);
            const payload = record.systemPayload as
              | { promptId?: string; state?: string }
              | undefined;
            if (payload?.promptId && typeof payload.state === 'string') {
              await settleInJournal(
                harness,
                authority,
                payload.promptId,
                payload.state as 'completed' | 'error' | 'cancelled',
              );
            }
          },
        },
      },
      sessionKey,
    );
    return await run(channels, authority);
  } finally {
    await lease.release().catch(() => undefined);
  }
}

const IDENTITY = {
  tenantId: 'tenant-1',
  channelInstanceId: 'mail-1',
  accountGeneration: 1,
  platformEventId: '1700:42',
  semanticRevision: 1,
};

const SCOPE = {
  kind: 'chat_thread' as const,
  senderId: null,
  chatId: 'alice@example.com',
  threadId: 'thread-1',
};

function inbound(
  overrides: Partial<ChannelSubmitInputParams> = {},
): ChannelSubmitInputParams {
  const identity = {
    ...IDENTITY,
    ...(overrides.accountGeneration !== undefined
      ? { accountGeneration: overrides.accountGeneration }
      : {}),
    ...(overrides.platformEventId !== undefined
      ? { platformEventId: overrides.platformEventId }
      : {}),
  };
  return {
    inputId: channelInputId(identity),
    channelInstanceId: 'mail-1',
    accountId: 'agent@example.com',
    accountGeneration: identity.accountGeneration,
    platformEventId: identity.platformEventId,
    semanticRevision: 1,
    scope: SCOPE,
    policy: {
      adapter: 'email',
      senderPolicy: 'allowlist',
      allowedSenders: ['alice@example.com'],
      dispatchMode: 'followup',
    },
    senderId: 'alice@example.com',
    chatId: 'alice@example.com',
    threadId: 'thread-1',
    subject: 'Build status',
    text: 'Please check the build.',
    attachments: [],
    replyContext: {
      parent: '<a@example.com>',
      references: ['<a@example.com>'],
    },
    ...overrides,
  };
}

const ROUTE_ID = channelRouteId({
  channelInstanceId: 'mail-1',
  accountId: 'agent@example.com',
  scope: SCOPE,
});

/** The turn the wake pump would run, settled as the harness records it. */
function settleTurn(
  harness: Harness,
  turnId: string,
  text: string,
  state: 'completed' | 'error' | 'cancelled' = 'completed',
  parts?: Array<{ text: string; thought?: boolean }>,
): void {
  const base = {
    parentUuid: null,
    sessionId,
    timestamp: new Date().toISOString(),
    cwd: '/workspace',
    version: 'hosted-harness/1',
  };
  harness.records.push(
    {
      ...base,
      uuid: `${turnId}:user`,
      type: 'user',
      daemonPromptId: turnId,
      message: { role: 'user', parts: [{ text: 'channel' }] },
    } as ChatRecord,
    {
      ...base,
      uuid: `${turnId}:assistant`,
      type: 'assistant',
      daemonPromptId: turnId,
      message: { role: 'model', parts: parts ?? [{ text }] },
    } as ChatRecord,
    {
      ...base,
      uuid: `${turnId}:result`,
      type: 'system',
      subtype: 'turn_result',
      systemPayload: {
        promptId: turnId,
        state,
        stopReason: state === 'completed' ? 'end_turn' : state,
        endedAt: Date.now(),
      },
    } as ChatRecord,
  );
}

async function settleInJournal(
  harness: Harness,
  authority: LocalManagedSessionAuthority,
  turnId: string,
  outcome: 'completed' | 'error' | 'cancelled' = 'completed',
  loopStop?: HostedLoopStop,
): Promise<void> {
  // The wake turn's journal settle, as `commitTurnComplete` records it:
  // the only thing that consumes a pending input. The commit-time fence
  // refuses a turn.settled whose result is not a published reader-facing
  // record, so the settle publishes one first.
  const stopReason = loopStop
    ? 'loop_detected'
    : outcome === 'completed'
      ? 'end_turn'
      : outcome;
  const resultRef = await harness.store.publish(
    'managed-turn-result',
    Buffer.from(
      JSON.stringify({
        uuid: `${turnId}:result`,
        parentUuid: null,
        sessionId,
        timestamp: new Date().toISOString(),
        type: 'system',
        subtype: 'turn_result',
        cwd: '/workspace',
        version: 'hosted-harness/1',
        systemPayload: {
          promptId: turnId,
          state: outcome,
          stopReason,
          endedAt: Date.now(),
          ...(loopStop ? { loopStop } : {}),
        },
      }),
      'utf8',
    ),
  );
  await authority.appendExecution(
    {
      operation: 'settleTurn',
      commandId: `${turnId}:settle`,
      sessionKey,
      contentDigest: 'd'.repeat(64),
    },
    [
      {
        v: 1,
        sequence: authority.committedSequence + 1,
        eventId: `${turnId}:settled`,
        sessionKey,
        kind: 'turn.settled',
        occurredAt: 5_000,
        subject: { type: 'turn', turnId },
        payload: {
          turnId,
          outcome,
          stopReason,
          resultRef,
          usageRef: null,
          pendingOwnersRef: null,
        },
      },
    ],
    { class: 'authority' },
  );
}

const RECEIPT = {
  providerMessageId: '<reply-1@example.com>',
  acceptedAt: 1_750_000_000_000,
  proofRef: null,
};

describe('HostedChannelSession inbound', () => {
  it('opens the route with the first input, admits a redelivery once, and keeps two events apart', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const first = await channels.submitInput(inbound());
      expect(first).toMatchObject({
        routeId: ROUTE_ID,
        routeRevision: 1,
        replayed: false,
        turnId: first.inputId,
      });
      const route = channels.route(ROUTE_ID);
      expect(route).toMatchObject({
        accountGeneration: 1,
        routeRevision: 1,
        sessionId,
        rootSessionId: sessionId,
        scope: SCOPE,
        run: { state: 'admitted' },
      });
      const pending = pendingSessionInputs(
        authority.eventsInSequenceRange(1, authority.committedSequence),
      );
      expect(pending.map((input) => [input.inputId, input.source])).toEqual([
        [first.inputId, 'channel'],
      ]);
      expect(await channels.turnText(first.inputId)).toContain(
        '<text>Please check the build.</text>',
      );

      // A provider redelivery: the same identity answers the committed
      // admission, with nothing new in the journal.
      const before = authority.committedSequence;
      const again = await channels.submitInput(inbound());
      expect(again).toMatchObject({ inputId: first.inputId, replayed: true });
      expect(authority.committedSequence).toBe(before);

      // A second real message with identical text is a second input on the
      // same route, committed alone — the binding does not move.
      const second = await channels.submitInput(
        inbound({ platformEventId: '1700:43' }),
      );
      expect(second.inputId).not.toBe(first.inputId);
      expect(second).toMatchObject({ routeId: ROUTE_ID, routeRevision: 1 });
      expect(
        authority.extensionRecord('channel_route', ROUTE_ID)?.revision,
      ).toBe(1);
      expect(
        pendingSessionInputs(
          authority.eventsInSequenceRange(1, authority.committedSequence),
        ).length,
      ).toBe(2);
    });
  });

  it('rolls the route over on a newer generation and refuses an older one', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      await channels.submitInput(inbound());
      const rolled = await channels.submitInput(
        inbound({ accountGeneration: 2, platformEventId: '1800:1' }),
      );
      expect(rolled).toMatchObject({ routeRevision: 2, replayed: false });
      expect(channels.route(ROUTE_ID)).toMatchObject({
        accountGeneration: 2,
        routeRevision: 2,
      });
      expect(
        authority.extensionRecord('channel_route', ROUTE_ID)?.revision,
      ).toBe(2);
      const before = authority.committedSequence;
      await expect(
        channels.submitInput(
          inbound({ accountGeneration: 1, platformEventId: '1700:99' }),
        ),
      ).rejects.toThrow(ChannelGenerationStaleError);
      expect(authority.committedSequence).toBe(before);
    });
  });

  it('refuses an adapter the gate does not admit, committing nothing', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const before = authority.committedSequence;
      await expect(
        channels.submitInput(
          inbound({
            policy: {
              adapter: 'slack',
              senderPolicy: 'open',
              allowedSenders: [],
              dispatchMode: 'followup',
            },
          }),
        ),
      ).rejects.toThrow(/adapter slack is not enabled/);
      expect(authority.committedSequence).toBe(before);
      expect(channels.route(ROUTE_ID)).toBeUndefined();
    });
  });

  it('stages inline attachments and lists oversized ones as omitted', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels) => {
      const small = Buffer.from('hello');
      const large = Buffer.alloc(64 * 1024 + 1, 1);
      const result = await channels.submitInput(
        inbound({
          attachments: [
            { fileName: 'notes.txt', mimeType: 'text/plain', bytes: small },
            {
              fileName: 'big.bin',
              mimeType: 'application/octet-stream',
              bytes: large,
            },
          ],
        }),
      );
      expect(result.attachments).toHaveLength(2);
      const [staged, omitted] = result.attachments;
      expect(staged).toMatchObject({
        fileName: 'notes.txt',
        byteLength: 5,
        digest: createHash('sha256').update(small).digest('hex'),
      });
      if (!('ref' in staged!)) throw new Error('first attachment not staged');
      expect((await harness.store.read(staged.ref)).toString()).toBe('hello');
      expect(omitted).toMatchObject({
        fileName: 'big.bin',
        byteLength: large.byteLength,
        omitted: 'too_large',
      });
      const text = await channels.turnText(result.inputId);
      expect(text).toContain('name="notes.txt"');
      expect(text).toContain('omitted="too_large"');
    });
  });

  it('refuses an over-byte envelope before any attachment byte is staged', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels) => {
      const publishes = vi.spyOn(harness.store, 'publish');
      // 30,000 €-characters fit the documented 32,000-char line, yet at
      // three UTF-8 bytes each they overflow the envelope's 64 KiB byte
      // bound. The refuse must land before anything is staged (R10 P1).
      await expect(
        channels.submitInput(
          inbound({
            text: '€'.repeat(30_000),
            attachments: [
              {
                fileName: 'a.txt',
                mimeType: 'text/plain',
                bytes: Buffer.from('note'),
              },
            ],
          }),
        ),
      ).rejects.toThrow(/byte_limit/);
      expect(publishes).not.toHaveBeenCalled();
      // The route admits the next valid input normally.
      const second = (
        await channels.submitInput(inbound({ platformEventId: '1700:77' }))
      ).inputId;
      expect(second).toMatch(/^chin-/);
      expect(publishes.mock.calls.length).toBeGreaterThan(0);
    });
  });
});

describe('HostedChannelSession outbound', () => {
  const toolCallCap = {
    loopType: LoopType.TURN_TOOL_CALL_CAP,
    toolCallCount: 1001,
    toolCallLimit: 1000,
  } as const;

  it('plans one reply per settled turn, idempotently, and reconciles on open', async () => {
    const harness = await createHarness();
    const inputId = (await withSession(
      harness,
      async (channels) => (await channels.submitInput(inbound())).inputId,
    ))!;
    await withSession(
      harness,
      async (channels, authority) => {
        // Nothing settled yet: nothing to plan.
        expect(await channels.planReply(inputId)).toBeUndefined();
        settleTurn(harness, inputId, 'The build is green.');
        await settleInJournal(harness, authority, inputId);
        const planned = await channels.planReply(inputId);
        expect(planned).toMatchObject({
          deliveryId: `${inputId}:reply`,
          routeId: ROUTE_ID,
          routeRevision: 1,
          sourceTurnId: inputId,
          run: { state: 'admitted', delivery: { state: 'planned' } },
        });
        expect(planned!.segments).toHaveLength(1);
        // Planning again is the same chain, not a second one.
        const again = await channels.planReply(inputId);
        expect(again).toEqual(planned);
        expect(
          authority.extensionRecord('channel_delivery', planned!.deliveryId)
            ?.revision,
        ).toBe(1);
        expect(channels.pendingDeliveries().map((d) => d.deliveryId)).toEqual([
          planned!.deliveryId,
        ]);
        expect(await channels.reconcileReplies()).toEqual([]);
      },
      { create: false },
    );
  });

  it.each([true, false])(
    'delivers a capped turn once with live planning %s',
    async (live) => {
      const harness = await createHarness();
      const draft = live ? 'Partial status report.' : '';
      const inputId = await withSession(
        harness,
        async (channels, authority) => {
          const { inputId } = await channels.submitInput(inbound());
          settleTurn(harness, inputId, draft, 'error', [
            { thought: true, text: 'Internal reasoning' },
            { text: draft },
          ]);
          await settleInJournal(
            harness,
            authority,
            inputId,
            'error',
            toolCallCap,
          );
          const events = authority.eventsInSequenceRange(
            1,
            authority.committedSequence,
          );
          expect(pendingSessionInputs(events)).toEqual([]);
          if (live) expect(await channels.planReply(inputId)).toBeDefined();
          return inputId;
        },
      );

      await withSession(
        harness,
        async (channels, authority) => {
          expect(await channels.reconcileReplies()).toEqual(
            live ? [] : [inputId],
          );
          const deliveryId = `${inputId}:reply`;
          expect(channels.pendingDeliveries().map((d) => d.deliveryId)).toEqual(
            [deliveryId],
          );
          expect(await channels.reconcileReplies()).toEqual([]);
          expect(
            authority.extensionRecord('channel_delivery', deliveryId)?.revision,
          ).toBe(1);
          const claim = await channels.claim(deliveryId);
          expect(claim.reply.replyContext).toEqual(inbound().replyContext);
          const [notice, ...draftParts] = claim.reply.text.split('\n\n');
          expect(notice).toContain('`model.maxToolCallsPerTurn` (1000)');
          expect(draftParts.join('\n\n')).toBe(draft);
          expect(claim.segments).toMatchObject([{ text: claim.reply.text }]);
        },
        { create: false },
      );
    },
  );

  it.each([
    ['completed', '   ', undefined],
    ['cancelled', 'partial', undefined],
    ['error', 'partial', undefined],
    ['error', 'partial', { loopType: LoopType.GLOBAL_TOOL_CALL_DUPLICATE }],
  ] as const)(
    'plans no reply for %s with text %j and loop stop %j',
    async (outcome, text, loopStop) => {
      const harness = await createHarness();
      await withSession(harness, async (channels, authority) => {
        const { inputId } = await channels.submitInput(inbound());
        settleTurn(harness, inputId, text, outcome);
        await settleInJournal(harness, authority, inputId, outcome, loopStop);
        expect(await channels.planReply(inputId)).toBeUndefined();
        expect(await channels.reconcileReplies()).toEqual([]);
      });
    },
  );

  it('plans from the journal settle of the production wiring, and one unplannable turn breaks nothing behind it', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      // A completed turn whose route then re-keys: its own reply can never
      // plan (the pin refuses), but every turn behind it must still get one.
      const stuck = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, stuck, 'Late answer.');
      await settleInJournal(harness, authority, stuck);
      const rolled = (
        await channels.submitInput(
          inbound({ accountGeneration: 2, platformEventId: '1800:1' }),
        )
      ).inputId;
      settleTurn(harness, rolled, 'Fresh answer.');
      await settleInJournal(harness, authority, rolled);
      // No turn_result record exists in the projection — none arrives
      // through the production sink — so this settle gate is journal-only.
      // A re-keyed pin no longer publishes behind its own refuse: the plan
      // simply never happens (R10 P2).
      expect(await channels.planReply(stuck)).toBeUndefined();
      expect(await channels.reconcileReplies()).toEqual([rolled]);
      expect(channels.delivery(`${rolled}:reply`)).toMatchObject({
        run: { delivery: { state: 'planned' } },
      });
      expect(channels.delivery(`${stuck}:reply`)).toBeUndefined();
      // A second open replays nothing and aborts nothing.
      expect(await channels.reconcileReplies()).toEqual([]);
    });
  });

  it('excludes thought parts from the planned reply', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, inputId, 'unused', 'completed', [
        { text: 'private reasoning marker', thought: true },
        { text: 'Public answer.' },
      ]);
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      const claimed = await channels.claim(planned.deliveryId);
      // Reasoning the model marked as thinking never becomes mail text.
      expect(claimed.reply.text).toBe('Public answer.');
      expect(claimed.segments).toEqual([
        {
          ordinal: 0,
          segmentId: `${planned.deliveryId}:0`,
          text: 'Public answer.',
        },
      ]);
    });
  });

  it('plans a long reply as ordered segments the ledger can carry', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      const text = 'x'.repeat(100_000);
      settleTurn(harness, inputId, text);
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      const claimed = await channels.claim(planned.deliveryId);
      // The segments carry the full answer in order; the representative
      // reply stays envelope-fitted, so publishing it stays inside the
      // inline bound even though the turn is 100 KB.
      expect(claimed.segments).toHaveLength(3);
      expect(claimed.segments.map((segment) => segment.segmentId)).toEqual([
        `${planned.deliveryId}:0`,
        `${planned.deliveryId}:1`,
        `${planned.deliveryId}:2`,
      ]);
      expect(claimed.segments.map((segment) => segment.ordinal)).toEqual([
        0, 1, 2,
      ]);
      expect(claimed.segments.map((segment) => segment.text).join('')).toBe(
        text,
      );
      expect(encodeChannelReply(claimed.reply).byteLength).toBeLessThanOrEqual(
        64 * 1024,
      );
      expect(claimed.reply.text).toContain('Reply truncated');
    });
  });

  it('receipts a multi-segment delivery partial until the last segment', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, inputId, 'x'.repeat(100_000));
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      const claimed = await channels.claim(planned.deliveryId);
      expect(claimed.segments).toHaveLength(3);
      const first = await channels.receipt(planned.deliveryId, 0, RECEIPT);
      expect(first.run.delivery?.state).toBe('partial');
      // A claim of the partial delivery answers only the proven-unsent
      // segments — the receipted one is never offered again.
      const resumed = await channels.claim(planned.deliveryId);
      expect(resumed.segments.map((segment) => segment.ordinal)).toEqual([
        1, 2,
      ]);
      const second = await channels.receipt(planned.deliveryId, 1, RECEIPT);
      expect(second.run.delivery?.state).toBe('partial');
      const delivered = await channels.receipt(planned.deliveryId, 2, RECEIPT);
      expect(delivered.run.delivery?.state).toBe('delivered');
      expect(channels.pendingDeliveries()).toEqual([]);
    });
  });

  it('plans an escape-heavy reply the serialized envelope bound can take', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      // Newlines and quotes double in the reply's JSON: the raw plan
      // serializes far past the inline envelope bound, so the
      // representative reply must shrink while the segments keep the
      // full answer.
      const text = '\n"'.repeat(50_000) + '🙂'.repeat(40_000);
      settleTurn(harness, inputId, text);
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      const claimed = await channels.claim(planned.deliveryId);
      expect(encodeChannelReply(claimed.reply).byteLength).toBeLessThanOrEqual(
        64 * 1024,
      );
      expect(claimed.segments.length).toBeGreaterThan(1);
      // The turn projection trims the answer before planning, so the
      // segments concatenate back to the trimmed text, losslessly.
      expect(claimed.segments.map((segment) => segment.text).join('')).toBe(
        text.trim(),
      );
      expect(claimed.reply.text.length).toBeLessThan(48 * 1024);
      // A further shrink still carries the truncation notice, and an emoji
      // at the cut point is dropped whole — never split into U+D83D that
      // the SMTP text would render as U+FFFD.
      expect(claimed.reply.text.endsWith(CHANNEL_TRUNCATION_NOTICE)).toBe(true);
      for (const piece of [
        claimed.reply.text,
        ...claimed.segments.map((segment) => segment.text),
      ]) {
        expect(
          /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
            piece,
          ),
        ).toBe(false);
      }
    });
  });

  it('plans at most 64 segments and marks an overflowing reply', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      const text = 'x'.repeat(64 * 48 * 1024 + 1_000);
      settleTurn(harness, inputId, text);
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      expect(planned.segments).toHaveLength(64);
      // The claim is bounded by the transport budget, so it carries only the
      // leading segments; read the plan's resources for the full picture.
      const claimed = await channels.claim(planned.deliveryId);
      expect(claimed.segments.length).toBeGreaterThan(0);
      expect(claimed.segments.length).toBeLessThan(64);
      // The representative reply keeps the capacity wording too — the shrink
      // must not swap it for the per-segment size notice.
      expect(claimed.reply.text.endsWith(CHANNEL_CAPACITY_NOTICE)).toBe(true);
      const texts = await Promise.all(
        planned.segments.map(async (segment) =>
          (await harness.store.read(segment.contentRef)).toString('utf8'),
        ),
      );
      expect(texts[63]!.endsWith(CHANNEL_CAPACITY_NOTICE)).toBe(true);
      // The overflow is visible, never silent: the join is a strict prefix
      // of the answer plus the notice.
      const join = texts.join('');
      const kept = join.slice(0, join.length - CHANNEL_CAPACITY_NOTICE.length);
      expect(text.startsWith(kept)).toBe(true);
      expect(kept.length).toBeLessThan(text.length);
    });
  });

  it('bounds a claim to the transport budget and resumes the rest by re-claim', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      // Escape-heavy so raw bytes and serialized bytes diverge ~2x: a raw-byte
      // cost model would over-pack a claim past the transport bound, while the
      // escaped-cost model keeps each answer under it.
      const text = '\n"'.repeat(250_000);
      settleTurn(harness, inputId, text);
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      expect(planned.segments.length).toBeGreaterThan(1);
      const collected: string[] = [];
      let delivery = planned;
      let claims = 0;
      while (claims++ < 64) {
        const claimed = await channels.claim(delivery.deliveryId);
        expect(claimed.segments.length).toBeGreaterThan(0);
        const claimBytes = claimed.segments.reduce(
          (sum, segment) =>
            sum + Buffer.byteLength(JSON.stringify(segment.text), 'utf8'),
          0,
        );
        expect(claimBytes).toBeLessThanOrEqual(
          MANAGED_CHANNEL_LIMITS.maxClaimTextBytes,
        );
        // The answer the control plane actually reads must stay under its
        // 1 MiB JSON cap (HttpSupport.MAXIMUM_JSON_BYTES) — measured on the
        // whole serialized claim, independent of the implementation's cost
        // formula.
        expect(
          Buffer.byteLength(JSON.stringify(claimed), 'utf8'),
        ).toBeLessThanOrEqual(1024 * 1024);
        for (const segment of claimed.segments) {
          collected[segment.ordinal] = segment.text;
          delivery = await channels.receipt(
            delivery.deliveryId,
            segment.ordinal,
            RECEIPT,
          );
        }
        if (delivery.run.delivery?.state === 'delivered') break;
      }
      expect(delivery.run.delivery?.state).toBe('delivered');
      expect(claims).toBeGreaterThan(1);
      expect(collected.join('')).toBe(text.trim());
    });
  });

  it('refuses an out-of-range receipt without committing anything', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, inputId, 'Done.');
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      const claimed = await channels.claim(planned.deliveryId);
      expect(claimed.segments).toHaveLength(1);
      const revision = () =>
        authority.extensionRecord('channel_delivery', planned.deliveryId)
          ?.revision;
      const before = revision();
      await expect(
        channels.receipt(planned.deliveryId, 5, RECEIPT),
      ).rejects.toThrow(/has no segment 5/);
      // The refusal committed nothing: the line is still sending at the
      // revision the claim left it on.
      expect(revision()).toBe(before);
      expect(channels.delivery(planned.deliveryId)!.run.delivery?.state).toBe(
        'sending',
      );
      await expect(
        channels.receipt(planned.deliveryId, 0, RECEIPT),
      ).resolves.toMatchObject({ run: { delivery: { state: 'delivered' } } });
    });
  });

  it('cancels a terminally run delivery unchanged instead of refusing endlessly (R10 P1)', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, inputId, 'Done.');
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      await channels.claim(planned.deliveryId);
      await channels.settle(planned.deliveryId, 'rejected');
      expect(channels.delivery(planned.deliveryId)!.run.delivery?.state).toBe(
        'rejected',
      );
      const before = authority.extensionRecord(
        'channel_delivery',
        planned.deliveryId,
      )?.revision;
      // The terminal-run line admits no further revision: answering
      // unchanged is the only idempotent cancel.
      const cancelled = await channels.cancel(planned.deliveryId);
      expect(cancelled.run.delivery?.state).toBe('rejected');
      expect(cancelled.cancelRequested).toBe(false);
      expect(
        authority.extensionRecord('channel_delivery', planned.deliveryId)
          ?.revision,
      ).toBe(before);
    });
  });

  it('plans nothing after a route re-keys, publishing nothing behind the stale pin (R10 P2)', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const first = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, first, 'Late answer.');
      await settleInJournal(harness, authority, first);
      // The account re-key rolls the route forward: the settled turn's
      // reply may not plan, or every retry orphans a fresh resource pair.
      await channels.submitInput(
        inbound({ accountGeneration: 2, platformEventId: '1800:2' }),
      );
      const publishes = vi.spyOn(harness.store, 'publish');
      expect(await channels.planReply(first)).toBeUndefined();
      expect(publishes).not.toHaveBeenCalled();
      expect(await channels.reconcileReplies()).toEqual([]);
      expect(publishes).not.toHaveBeenCalled();
    });
  });

  it('settles an interrupted channel wake turn instead of freezing the Session', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const first = (await channels.submitInput(inbound())).inputId;
      // The wake turn began — its user record is minted — and the Harness
      // died before the model ever answered.
      harness.records.push({
        parentUuid: null,
        sessionId,
        timestamp: new Date().toISOString(),
        cwd: '/workspace',
        version: 'hosted-harness/1',
        uuid: `${first}:user`,
        type: 'user',
        daemonPromptId: first,
        message: { role: 'user', parts: [{ text: 'channel' }] },
      } as ChatRecord);
      // The recovery fleet's channel settlement: terminal, always, without
      // a reply — and exactly once, whatever races it.
      expect(await channels.settleInterruptedWake(first)).toBe(true);
      expect(await channels.settleInterruptedWake(first)).toBe(true);
      const settles = authority
        .eventsInSequenceRange(1, authority.committedSequence)
        .filter(
          (event) =>
            event.kind === 'turn.settled' && event.payload['turnId'] === first,
        );
      expect(settles).toHaveLength(1);
      expect(settles[0]!.payload).toMatchObject({
        turnId: first,
        outcome: 'cancelled',
      });
      // The interrupted input never plans, and the pump owes nothing for it.
      expect(await channels.planReply(first)).toBeUndefined();
      expect(
        pendingSessionInputs(
          authority.eventsInSequenceRange(1, authority.committedSequence),
        ),
      ).toEqual([]);
      // The thread resumes: the next input of the same route admits, its
      // turn settles, its reply plans.
      const second = (
        await channels.submitInput(inbound({ platformEventId: '1700:50' }))
      ).inputId;
      settleTurn(harness, second, 'Recovered.');
      await settleInJournal(harness, authority, second);
      const planned = await channels.planReply(second);
      expect(planned).toMatchObject({ deliveryId: `${second}:reply` });
      expect(await channels.reconcileReplies()).toEqual([]);
    });
  });

  it('reconciles a settle → plan crash window on the next open', async () => {
    const harness = await createHarness();
    const inputId = (await withSession(harness, async (channels, authority) => {
      const id = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, id, 'Answer.');
      await settleInJournal(harness, authority, id);
      // The process died before planReply ran.
      return id;
    }))!;
    await withSession(
      harness,
      async (channels) => {
        expect(await channels.reconcileReplies()).toEqual([inputId]);
        expect(channels.delivery(`${inputId}:reply`)).toMatchObject({
          run: { delivery: { state: 'planned' } },
        });
        expect(await channels.reconcileReplies()).toEqual([]);
      },
      { create: false },
    );
  });

  it('claims, receipts and delivers; a receipt replay answers the same state', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, inputId, 'Done.');
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      const claimed = await channels.claim(planned.deliveryId);
      expect(claimed.delivery.run).toMatchObject({
        state: 'running',
        delivery: { state: 'sending' },
      });
      expect(claimed.reply).toEqual({
        text: 'Done.',
        replyContext: {
          parent: '<a@example.com>',
          references: ['<a@example.com>'],
        },
      });
      expect(claimed.segments).toEqual([
        { ordinal: 0, segmentId: `${planned.deliveryId}:0`, text: 'Done.' },
      ]);
      // A second claim of a sending delivery restates, never re-revises.
      const revision = authority.extensionRecord(
        'channel_delivery',
        planned.deliveryId,
      )?.revision;
      expect((await channels.claim(planned.deliveryId)).delivery).toEqual(
        claimed.delivery,
      );
      expect(
        authority.extensionRecord('channel_delivery', planned.deliveryId)
          ?.revision,
      ).toBe(revision);
      const delivered = await channels.receipt(planned.deliveryId, 0, RECEIPT);
      expect(delivered.run).toMatchObject({
        state: 'settled',
        delivery: { state: 'delivered' },
      });
      expect(delivered.segments[0]!.receipt).toEqual(RECEIPT);
      expect(await channels.receipt(planned.deliveryId, 0, RECEIPT)).toEqual(
        delivered,
      );
      await expect(
        channels.receipt(planned.deliveryId, 0, {
          ...RECEIPT,
          providerMessageId: '<other@example.com>',
        }),
      ).rejects.toThrow(/already has a receipt/);
      expect(channels.pendingDeliveries()).toEqual([]);
      await expect(channels.claim(planned.deliveryId)).rejects.toThrow(
        /cannot be claimed/,
      );
    });
  });

  it('records a claim-fenced unknown after a send, never resends by itself, and resends only on request', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, inputId, 'Done.');
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      await channels.claim(planned.deliveryId);
      const operationId = `channel-reconcile:${'a'.repeat(64)}`;
      const commit = vi.spyOn(authority, 'commitExtensionRecord');
      const unknown = await channels.settle(
        planned.deliveryId,
        'unknown',
        operationId,
      );
      expect(commit.mock.calls.at(-1)?.[0]).toMatchObject({
        commandId: operationId,
        operation: 'acceptChannelReceipt',
      });
      expect(unknown.run).toMatchObject({
        state: 'waiting',
        reason: null,
        delivery: { state: 'unknown' },
      });
      expect(await channels.settle(planned.deliveryId, 'unknown')).toEqual(
        unknown,
      );
      // Unknown is not pending work: no dispatcher picks it up again.
      expect(channels.pendingDeliveries()).toEqual([]);
      await expect(channels.claim(planned.deliveryId)).rejects.toThrow(
        /cannot be claimed/,
      );
      // An explicit resend is a new chain with the unsent segment.
      const resent = await channels.resend(planned.deliveryId);
      expect(resent.deliveryId).toBe(`${planned.deliveryId}:r1`);
      expect(resent.segments.map((segment) => segment.segmentId)).toEqual([
        `${planned.deliveryId}:0`,
      ]);
      expect(channels.delivery(planned.deliveryId)).toEqual(unknown);
      expect(channels.pendingDeliveries().map((d) => d.deliveryId)).toEqual([
        resent.deliveryId,
      ]);
      const second = await channels.resend(planned.deliveryId);
      expect(second.deliveryId).toBe(`${planned.deliveryId}:r2`);
      // A late provider proof still completes the original chain.
      const late = await channels.receipt(planned.deliveryId, 0, RECEIPT);
      expect(late.run).toMatchObject({
        state: 'settled',
        delivery: { state: 'delivered' },
      });
      await expect(channels.resend(planned.deliveryId)).rejects.toThrow(
        /cannot be resent/,
      );
      // The chain is terminal now: a conflicting settle is answered with
      // the committed chain, never a new revision — the caller's ledger
      // follows the authority instead of looping on a refusal.
      const revision = authority.extensionRecord(
        'channel_delivery',
        planned.deliveryId,
      )?.revision;
      expect(
        (await channels.settle(planned.deliveryId, 'unknown')).run,
      ).toMatchObject({
        state: 'settled',
        delivery: { state: 'delivered' },
      });
      expect(
        (await channels.settle(planned.deliveryId, 'rejected')).run,
      ).toMatchObject({
        state: 'settled',
        delivery: { state: 'delivered' },
      });
      expect(
        authority.extensionRecord('channel_delivery', planned.deliveryId)
          ?.revision,
      ).toBe(revision);
    });
  });

  it('deduplicates a resend by its stable request key across lost answers', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const inputId = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, inputId, 'Done.');
      await settleInJournal(harness, authority, inputId);
      const planned = (await channels.planReply(inputId))!;
      await channels.claim(planned.deliveryId);
      await channels.settle(planned.deliveryId, 'unknown');

      const first = await channels.resend(planned.deliveryId, 'retry-key-1');
      const revised = authority.extensionRecord(
        'channel_delivery',
        first.deliveryId,
      )?.revision;
      expect(first.deliveryId).not.toBe(`${planned.deliveryId}:r1`);
      expect(first.deliveryId.startsWith(`${planned.deliveryId}:r`)).toBe(true);
      expect(
        (await channels.resend(planned.deliveryId, 'retry-key-1')).deliveryId,
      ).toBe(first.deliveryId);
      expect(
        authority.extensionRecord('channel_delivery', first.deliveryId)
          ?.revision,
      ).toBe(revised);

      const other = await channels.resend(planned.deliveryId, 'retry-key-2');
      expect(other.deliveryId).not.toBe(first.deliveryId);
      expect(channels.pendingDeliveries()).toHaveLength(2);

      await channels.receipt(planned.deliveryId, 0, RECEIPT);
      expect(
        (await channels.resend(planned.deliveryId, 'retry-key-1')).deliveryId,
      ).toBe(first.deliveryId);
    });
  });

  it('rejects, cancels a planned delivery, and only records a cancel request while sending', async () => {
    const harness = await createHarness();
    await withSession(harness, async (channels, authority) => {
      const first = (await channels.submitInput(inbound())).inputId;
      settleTurn(harness, first, 'One.');
      await settleInJournal(harness, authority, first);
      const planned = (await channels.planReply(first))!;
      const cancelled = await channels.cancel(planned.deliveryId);
      expect(cancelled.run).toMatchObject({
        state: 'cancelled',
        delivery: { state: 'cancelled' },
      });
      expect(cancelled.cancelRequested).toBe(true);
      expect(await channels.cancel(planned.deliveryId)).toEqual(cancelled);

      const second = (
        await channels.submitInput(inbound({ platformEventId: '1700:60' }))
      ).inputId;
      settleTurn(harness, second, 'Two.');
      await settleInJournal(harness, authority, second);
      const other = (await channels.planReply(second))!;
      await channels.claim(other.deliveryId);
      const requested = await channels.cancel(other.deliveryId);
      expect(requested).toMatchObject({
        cancelRequested: true,
        run: { delivery: { state: 'sending' } },
      });
      const rejected = await channels.settle(other.deliveryId, 'rejected');
      expect(rejected.run).toMatchObject({
        state: 'failed',
        delivery: { state: 'rejected' },
      });
      const resent = await channels.resend(other.deliveryId);
      expect(resent.deliveryId).toBe(`${other.deliveryId}:r1`);
    });
  });

  it.each([undefined, toolCallCap])(
    'refuses a reply against a route re-keyed since the input (loop stop %j)',
    async (loopStop) => {
      const harness = await createHarness();
      const outcome = loopStop ? 'error' : 'completed';
      await withSession(harness, async (channels, authority) => {
        const inputId = (await channels.submitInput(inbound())).inputId;
        await channels.submitInput(
          inbound({ accountGeneration: 2, platformEventId: '1800:1' }),
        );
        settleTurn(harness, inputId, 'Late answer.', outcome);
        await settleInJournal(harness, authority, inputId, outcome, loopStop);
        // The plan pins the input's revision; the binding has moved on, so
        // the old generation creates no new effect AND no orphan byte pair
        // (R10 P2: the pin is checked before anything is published).
        const publishes = vi.spyOn(harness.store, 'publish');
        expect(await channels.planReply(inputId)).toBeUndefined();
        expect(publishes).not.toHaveBeenCalled();
        expect(channels.delivery(`${inputId}:reply`)).toBeUndefined();
      });
    },
  );
});
