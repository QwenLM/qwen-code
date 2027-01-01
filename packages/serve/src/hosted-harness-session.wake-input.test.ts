/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BOOT_ID,
  SESSION_ID,
  app,
  headers,
  settleTimeoutMs,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import {
  capturedWakeSession,
  fireBody,
  prewriteAutomationSession,
} from './hosted-harness-session-wake.test-helper.js';
import {
  ManagedSessionStoreHttpError,
  ManagedSessionStoreTransportError,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import supertest from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { enqueueHostedWakeContinuation } from './hosted-wake-continuation.js';
import * as stdio from './support/utils/stdioHelpers.js';

// A Session without a Workspace: its load does not read the pending inputs,
// so the wake pump is the first to ask the Store for them.
describe('a wake input that the Store does not serve', () => {
  useHostedTextSession();
  let server: Awaited<ReturnType<typeof app>> | undefined;
  afterEach(async () => {
    if (server)
      await headers(supertest(server).delete(`/session/${SESSION_ID}`));
    server = undefined;
    vi.restoreAllMocks();
  });

  /** Loads the Session. `answer` replaces the reads of one input while it
   * returns something: those of `resourceId`, or of the first input read. */
  async function open(
    answer: () => Error | Buffer | undefined,
    resourceId?: string,
  ) {
    const { read } = LocalManagedSessionResourceStore.prototype;
    let replaced = resourceId;
    vi.spyOn(
      LocalManagedSessionResourceStore.prototype,
      'read',
    ).mockImplementation(async function (
      this: LocalManagedSessionResourceStore,
      ref,
    ) {
      if (ref.kind === 'managed-input') replaced ??= ref.resourceId;
      const given = ref.resourceId === replaced ? answer() : undefined;
      if (given instanceof Error) throw given;
      return given ?? read.call(this, ref);
    });
    const stderr = vi.spyOn(stdio, 'writeStderrLineSafe');
    server = await app();
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
    return {
      clientId: loaded.body.clientId as string,
      linesAbout: (turnId: string) =>
        stderr.mock.calls
          .map(([line]) => line)
          .filter((line) => line.includes(turnId)),
    };
  }

  /** What the journal settled a Turn with. */
  const settledAs = (turnId: string) =>
    capturedWakeSession().managed.authority.findLastEvent(
      (event) =>
        event.kind === 'turn.settled' && event.payload['turnId'] === turnId,
    )?.payload;

  /** Loads a Session with one queued automation run. */
  async function load(answer: () => Error | Buffer | undefined) {
    const turnId = await prewriteAutomationSession();
    const { clientId, linesAbout } = await open(answer);
    const fire = async (occurrenceKey?: string) => {
      const answer = await headers(
        supertest(server!).post(
          `/session/${SESSION_ID}/automations/operations`,
        ),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({ operationId: randomUUID(), ...fireBody(1, occurrenceKey) });
      return answer.body.run as { state: string };
    };
    return {
      turnId,
      /** The run of one occurrence, once it has reached `expected`. */
      runReaches: (expected: string, occurrenceKey?: string) =>
        vi.waitFor(
          async () => expect((await fire(occurrenceKey)).state).toBe(expected),
          { timeout: settleTimeoutMs(), interval: 50 },
        ),
      linesAboutTurn: () => linesAbout(turnId),
    };
  }

  const LATER = 'later:notify';

  /** A Session whose wake continuation died inside its attempt, with one more
   * notification queued behind it. */
  async function prewriteStartedContinuation() {
    const key = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: key,
    });
    const managed = await openManagedSession({
      runtimeBaseDir: state.root,
      transcriptPath: '',
      sessionId: SESSION_ID,
      sessionKey: key,
      cwd: state.root,
      version: 'hosted-harness/1',
      workerId: BOOT_ID,
      activationLeaseDurationMs: 60_000,
      journalStore: new LocalJsonlManagedSessionJournalStore({
        runtimeBaseDir: state.root,
        sessionId: SESSION_ID,
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      }),
      resourceStore: resources,
      create: {
        definitionRef: await resources.publish(
          'managed-definition',
          Buffer.from(
            JSON.stringify({ engine: 'managed', sessionId: SESSION_ID }),
          ),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-root',
          Buffer.from(JSON.stringify({ cwd: state.root })),
        ),
        createdBy: 'hosted-harness',
      },
    });
    const notify = async (turnId: string) =>
      managed.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: turnId,
          sessionKey: key,
          contentDigest: 'a'.repeat(64),
        },
        {
          inputId: turnId,
          turnId,
          source: 'monitor',
          contentRef: await resources.publish(
            'managed-input',
            Buffer.from(JSON.stringify({ text: turnId })),
          ),
          admissionRef: await resources.publish(
            'managed-admission',
            Buffer.from('{}'),
          ),
          deadline: null,
          wakeReason: 'input',
        },
      );
    const write = (record: Partial<ChatRecord>) =>
      managed.sink.write({
        uuid: randomUUID(),
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        cwd: state.root,
        version: 'hosted-harness/1',
        ...record,
      } as ChatRecord);
    const resourceOf = (turnId: string) => {
      const accepted = managed.authority.findLastEvent(
        (event) =>
          event.kind === 'input.accepted' && event.payload['turnId'] === turnId,
      );
      return (accepted!.payload['contentRef'] as { resourceId: string })
        .resourceId;
    };
    try {
      const notification = 'watched:notify';
      await notify(notification);
      const turnId = (await enqueueHostedWakeContinuation(
        managed,
        notification,
      ))!;
      await write({
        type: 'system',
        subtype: 'turn_result',
        systemPayload: {
          promptId: notification,
          state: 'error',
          stopReason: 'error',
          endedAt: Date.now(),
        } as never,
      });
      await write({
        type: 'user',
        daemonPromptId: turnId,
        message: { role: 'user', parts: [{ text: 'continue' }] },
      });
      await notify(LATER);
      return {
        turnId,
        inputs: {
          continuation: resourceOf(turnId),
          notification: resourceOf(notification),
        },
      };
    } finally {
      await managed.close().catch(() => undefined);
    }
  }

  const completes = (turnId: string) =>
    vi.waitFor(
      () => expect(settledAs(turnId)).toMatchObject({ outcome: 'completed' }),
      { timeout: settleTimeoutMs(), interval: 50 },
    );

  it.each([
    new ManagedSessionStoreTransportError('Store unreachable'),
    new ManagedSessionStoreHttpError(503, 'unavailable', 'Store unavailable'),
    new ManagedSessionStoreHttpError(
      409,
      'managed_session_writer_boot_lapsed',
      'Boot lapsed',
    ),
  ])('is waited for when a later read may succeed: %s', async (fault) => {
    const faults = [fault, fault];
    const { runReaches, linesAboutTurn } = await load(() => faults.shift());
    await runReaches('settled');
    expect(faults).toEqual([]);
    expect(state.model).toHaveBeenCalledTimes(1);
    expect(linesAboutTurn()).toEqual([
      expect.stringContaining('waits for the Store to answer its input'),
    ]);
  });

  it.each([
    [404, 'managed_session_resource_not_found'],
    [409, 'managed_session_resource_missing'],
    [500, 'managed_session_resource_corrupt'],
  ])('ends only its own Turn when it is lost: %i %s', async (status, code) => {
    const { turnId, runReaches, linesAboutTurn } = await load(
      () => new ManagedSessionStoreHttpError(status, code, 'No input'),
    );
    await runReaches('failed');
    expect(state.model).not.toHaveBeenCalled();
    expect(capturedWakeSession().blocked).toBe(false);
    expect(settledAs(turnId)).toMatchObject({
      outcome: 'error',
      stopReason: 'input_unreadable',
    });
    expect(linesAboutTurn()).toEqual([
      expect.stringMatching(/cannot serve its input: .*No input$/),
    ]);

    await runReaches('settled', 'schedule:2026-03-09T07:00:00Z');
    expect(state.model).toHaveBeenCalledTimes(1);
  });

  it('is not reported as a wait when it is served but has no text', async () => {
    const { linesAboutTurn } = await load(() => Buffer.from('{}'));
    await vi.waitFor(() => expect(capturedWakeSession().blocked).toBe(true), {
      timeout: settleTimeoutMs(),
    });
    expect(linesAboutTurn()).toEqual([]);
  });

  it.each(['continuation', 'notification'] as const)(
    'ends a continuation that had started when the input of the %s is lost',
    async (input) => {
      const { turnId, inputs } = await prewriteStartedContinuation();
      const { linesAbout } = await open(
        () =>
          new ManagedSessionStoreHttpError(
            404,
            'managed_session_resource_not_found',
            'No input',
          ),
        inputs[input],
      );
      await completes(LATER);
      expect(settledAs(turnId)).toMatchObject({
        outcome: 'error',
        stopReason: 'input_unreadable',
      });
      expect(state.model).toHaveBeenCalledTimes(1);
      expect(capturedWakeSession().blocked).toBe(false);
      expect(linesAbout(turnId).at(-1)).toMatch(
        /settled without a continuation .*No input$/,
      );
      expect(linesAbout('could not be settled')).toEqual([]);
    },
  );

  it('continues again when the fault of its crash recovery passes', async () => {
    const { turnId, inputs } = await prewriteStartedContinuation();
    const fault = new ManagedSessionStoreHttpError(503, 'unavailable', 'Down');
    // The pump reads the input first, then the recovery does.
    const faults = [undefined, fault];
    const { linesAbout } = await open(
      () => faults.shift(),
      inputs.continuation,
    );
    await completes(LATER);
    expect(linesAbout('could not be settled')).toHaveLength(1);
    expect(settledAs(turnId)).toMatchObject({
      outcome: 'error',
      stopReason: 'error',
    });
    // Its successor and the later notification.
    await vi.waitFor(() => expect(state.model).toHaveBeenCalledTimes(2), {
      timeout: settleTimeoutMs(),
    });
  });
});
