/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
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
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { randomUUID } from 'node:crypto';
import supertest from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

  /** Loads a Session with one queued automation run. The reads of that run's
   * input fail while `fault` returns an error. */
  async function load(fault: () => Error | undefined) {
    const turnId = await prewriteAutomationSession();
    const { read } = LocalManagedSessionResourceStore.prototype;
    let first: string | undefined;
    vi.spyOn(
      LocalManagedSessionResourceStore.prototype,
      'read',
    ).mockImplementation(async function (
      this: LocalManagedSessionResourceStore,
      ref,
    ) {
      if (ref.kind === 'managed-input') first ??= ref.resourceId;
      const error = ref.resourceId === first ? fault() : undefined;
      if (error) throw error;
      return read.call(this, ref);
    });
    const stderr = vi.spyOn(stdio, 'writeStderrLineSafe');
    server = await app();
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
    const fire = async (occurrenceKey?: string) => {
      const answer = await headers(
        supertest(server!).post(
          `/session/${SESSION_ID}/automations/operations`,
        ),
      )
        .set('X-Qwen-Client-Id', loaded.body.clientId as string)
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
      linesAboutTurn: () =>
        stderr.mock.calls
          .map(([line]) => line)
          .filter((line) => line.includes(turnId)),
    };
  }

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
    const { blocked, managed } = capturedWakeSession();
    expect(blocked).toBe(false);
    expect(
      managed.authority.findLastEvent(
        (event) =>
          event.kind === 'turn.settled' && event.payload['turnId'] === turnId,
      )?.payload,
    ).toMatchObject({ outcome: 'error', stopReason: 'input_unreadable' });
    expect(linesAboutTurn()).toEqual([
      expect.stringMatching(/cannot serve its input: .*No input$/),
    ]);

    await runReaches('settled', 'schedule:2026-03-09T07:00:00Z');
    expect(state.model).toHaveBeenCalledTimes(1);
  });
});
