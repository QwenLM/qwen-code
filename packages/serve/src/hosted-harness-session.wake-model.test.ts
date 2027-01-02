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
  hookPin,
  settleTimeoutMs,
  state,
  store,
  useHostedTextSession,
  wakeDeps,
} from './hosted-harness-session.test-helper.js';
import * as hostedModel from './hosted-harness-model.js';
import { childAgentsOf } from './hosted-harness-session/interaction-routes.js';
import type { HostedSession } from './hosted-harness-session/session-state.js';
import { shownWakeSource } from './hosted-harness-session/wake-recovery.js';
import { mockBrokerBroker } from './hosted-harness-session-wake.test-helper.js';
import { MonitorWakeTransientReadError } from './hosted-monitor-wake.js';
import {
  ManagedSessionStoreHttpError,
  ManagedSessionStoreTransportError,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { AUTONOMOUS_SENTINEL_DYNAMIC } from '@qwen-code/qwen-code-core/skills/bundled/loop/autonomous-loop.js';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import supertest from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as stdio from './support/utils/stdioHelpers.js';

const key = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  sessionId: SESSION_ID,
};
const FIRST = 'loop:wakeup-first';
const SECOND = 'loop:wakeup-second';

describe('the model of a Turn the Harness starts itself', () => {
  useHostedTextSession();
  let server: Awaited<ReturnType<typeof app>> | undefined;
  afterEach(async () => {
    if (server)
      await headers(supertest(server).delete(`/session/${SESSION_ID}`));
    server = undefined;
    vi.restoreAllMocks();
  });

  /** A Session whose loop wakeups `turnIds` are due. */
  async function openSession(turnIds: string[], text = 'tick') {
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
            JSON.stringify({
              engine: 'managed',
              sessionId: SESSION_ID,
              toolProfile: 'hosted-workspace-shell/1',
              hookCatalog: hookPin,
            }),
          ),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-root',
          Buffer.from(JSON.stringify({ cwd: state.root })),
        ),
        createdBy: 'hosted-harness',
      },
    });
    try {
      for (const turnId of turnIds)
        await managed.authority.submitInput(
          {
            operation: 'submitInput',
            commandId: turnId,
            sessionKey: key,
            contentDigest: 'a'.repeat(64),
          },
          {
            inputId: turnId,
            turnId,
            source: 'loop',
            contentRef: await resources.publish(
              'managed-input',
              Buffer.from(JSON.stringify({ text })),
            ),
            admissionRef: await resources.publish(
              'managed-admission',
              Buffer.from('{}'),
            ),
            deadline: null,
            wakeReason: 'input',
            notBefore: Date.now() - 1_000,
          },
        );
    } finally {
      await managed.close().catch(() => undefined);
    }
    mockBrokerBroker();
    state.model.mockReset();
    state.model.mockResolvedValue({ text: 'done', model: 'stub-model' });
    server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
    return loaded.body.clientId as string;
  }

  /** The recorded result of a Turn, once it has settled. */
  const resultOf = (turnId: string) =>
    vi.waitFor(
      async () => {
        const { events } = await LocalJsonlManagedSessionJournalStore.read({
          transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
          runtimeBaseDir: state.root,
          sessionKey: key,
        });
        const settled = events.filter(
          (event) =>
            event.kind === 'turn.settled' && event.payload['turnId'] === turnId,
        );
        expect(settled).toHaveLength(1);
        return settled[0]!.payload;
      },
      { timeout: settleTimeoutMs(), interval: 50 },
    );
  const modelInputOf = (turnId: string) =>
    state.model.mock.calls
      .map(([input]) => input)
      .filter((input) => input.promptId === turnId);

  it('runs on the model that the Store froze for it', async () => {
    state.turnSettings.set(FIRST, {
      modelSelection: { modelId: 'session-model', revision: 3 },
    });
    await openSession([FIRST]);
    expect(await resultOf(FIRST)).toMatchObject({ outcome: 'completed' });
    expect(modelInputOf(FIRST)).toEqual([
      expect.objectContaining({
        modelSelection: { modelId: 'session-model', revision: 3 },
      }),
    ]);
    expect(state.turnSettingsReads).toEqual([FIRST]);
  });

  it.each([
    new ManagedSessionStoreTransportError('Store unreachable'),
    new ManagedSessionStoreHttpError(503, 'unavailable', 'Store unavailable'),
  ])('waits for a Store that cannot answer: %s', async (fault) => {
    // One fault alone could also be a Turn that started and read again.
    state.turnSettingsFaults = [fault, fault];
    const stderr = vi.spyOn(stdio, 'writeStderrLineSafe');
    state.turnSettings.set(FIRST, {
      modelSelection: { modelId: 'session-model', revision: 3 },
    });
    await openSession([FIRST, SECOND]);
    expect(await resultOf(FIRST)).toMatchObject({ outcome: 'completed' });
    expect(modelInputOf(FIRST)[0]?.modelSelection?.modelId).toBe(
      'session-model',
    );
    expect(await resultOf(SECOND)).toMatchObject({ outcome: 'completed' });
    expect(state.turnSettingsReads).toEqual([FIRST, FIRST, FIRST, SECOND]);
    expect(
      stderr.mock.calls.filter(([line]) =>
        line.includes('waits for the Store to answer its settings'),
      ),
    ).toHaveLength(1);
  });

  it('reports once that it waits to learn whether it was cancelled', async () => {
    let start!: () => void;
    wakeDeps.runTurnGate = new Promise<void>((resolve) => (start = resolve));
    const stderr = vi.spyOn(stdio, 'writeStderrLineSafe');
    await openSession([FIRST]);
    const { session } = wakeDeps.last as { session: HostedSession };
    session.publicChildAgentsVersion = 1;
    const fault = new MonitorWakeTransientReadError('Store unreachable');
    const cancelled = vi
      .spyOn(session.childAgents!, 'cancelledNotification')
      .mockRejectedValueOnce(fault)
      .mockRejectedValueOnce(fault);
    start();
    expect(await resultOf(FIRST)).toMatchObject({ outcome: 'completed' });
    expect(cancelled.mock.calls.length).toBeGreaterThan(2);
    expect(
      stderr.mock.calls.filter(([line]) =>
        line.includes('waits for the Store to answer its cancellation'),
      ),
    ).toHaveLength(1);
  });

  it('skips the Store-backed child cancellation read for an unreadable turn', async () => {
    let start!: () => void;
    wakeDeps.runTurnGate = new Promise<void>((resolve) => (start = resolve));
    await openSession([FIRST]);
    const deps = wakeDeps.last as {
      session: HostedSession;
      cancelled: (turn: {
        turnId: string;
        text: string;
        source?: string;
        unreadable?: unknown;
      }) => Promise<boolean>;
    };
    deps.session.publicChildAgentsVersion = 1;
    const childCancel = vi
      .spyOn(deps.session.childAgents!, 'cancelledNotification')
      .mockRejectedValue(
        new MonitorWakeTransientReadError('Store unreachable'),
      );
    await expect(
      deps.cancelled({
        turnId: 'child-1:accept:notify',
        text: '',
        source: 'child_agent',
        unreadable: new Error('gone'),
      }),
    ).resolves.toBe(false);
    expect(childCancel).not.toHaveBeenCalled();
    childCancel.mockRestore();
    start();
    expect(await resultOf(FIRST)).toMatchObject({ outcome: 'completed' });
  });

  it('reviews the content of a loop fire on the same model', async () => {
    const review = vi.fn(async () => ({ allowed: true, reason: null }));
    const create = vi
      .spyOn(hostedModel, 'createHostedLoopFireClassifier')
      .mockReturnValue(review);
    state.turnSettings.set(FIRST, {
      modelSelection: { modelId: 'session-model', revision: 3 },
    });
    await openSession([FIRST], AUTONOMOUS_SENTINEL_DYNAMIC);
    expect(await resultOf(FIRST)).toMatchObject({ outcome: 'completed' });
    expect(review).toHaveBeenCalledWith(expect.anything(), FIRST);
    const { modelSelection } = create.mock.calls[0]![0];
    await expect(modelSelection!(FIRST)).resolves.toEqual({
      modelId: 'session-model',
      revision: 3,
    });
    expect(state.turnSettingsReads).toEqual([FIRST]);

    // The review cannot take the endpoint that a child's route names.
    const { session } = wakeDeps.last as { session: HostedSession };
    session.publicChildModelRoute = {
      authType: 'openai',
      endpointDigest: 'a'.repeat(64),
      providerPin: 'b'.repeat(64),
    };
    await expect(modelSelection!(FIRST)).resolves.toBeUndefined();
  });

  it('launches a child with the revision of that model', async () => {
    const session = {
      childAgents: {},
      managed: {
        authority: { findLastEvent: () => ({ payload: { source: 'loop' } }) },
      },
      stores: {
        approvalSelection: async () => ({ mode: 'default', revision: 0 }),
        turnSettings: async () => ({
          modelSelection: { modelId: 'session-model', revision: 3 },
        }),
      },
    } as unknown as HostedSession;
    await expect(
      childAgentsOf(session)!.snapshot(FIRST, 'session-model', {
        authType: 'openai',
        endpointDigest: 'a'.repeat(64),
        providerPin: 'b'.repeat(64),
      }),
    ).resolves.toMatchObject({ sourcePromptId: FIRST, modelRevision: 3 });
  });

  it('marks its reply with what started it, and a reply to a prompt with nothing', async () => {
    const clientId = await openSession([FIRST]);
    await resultOf(FIRST);
    const { session } = wakeDeps.last as { session: HostedSession };
    const prompt = [{ type: 'text', text: 'hello' }];
    const promptId = randomUUID();
    // The journal shows the first Turn as settled shortly before the Session
    // takes a prompt again.
    await vi.waitFor(
      () =>
        headers(supertest(server!).post(`/session/${SESSION_ID}/prompt`))
          .set('X-Qwen-Client-Id', clientId)
          .send({
            prompt,
            promptId,
            payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
          })
          .expect(202),
      { timeout: settleTimeoutMs(), interval: 50 },
    );
    expect(await resultOf(promptId)).toMatchObject({ outcome: 'completed' });
    const replies = (await session.managed.sink.project()).filter(
      (record) => record.type === 'assistant',
    );
    expect(
      replies.map((record) => [record.daemonPromptId, record.hostedWakeSource]),
    ).toEqual([
      [FIRST, 'loop'],
      [promptId, undefined],
    ]);
  });

  it.each([
    ['automation', 'automation'],
    ['child_agent', 'child_agent'],
    ['session_message', 'session_message'],
    // The channel gets this reply, and the Session view does not repeat it.
    ['channel', undefined],
    ['hosted-harness', undefined],
  ])('shows a Turn started by %s as %s', (source, shown) => {
    const session = {
      managed: {
        authority: {
          committedSequence: 1,
          eventOutline: () => [
            { kind: 'input.accepted', payload: { turnId: 'turn', source } },
          ],
        },
      },
    } as unknown as HostedSession;
    expect(shownWakeSource(session, 'turn')).toBe(shown);
  });

  it('ends only the Turn whose model is no longer available', async () => {
    state.turnSettings.set(FIRST, { modelUnavailable: true });
    await openSession([FIRST, SECOND]);
    expect(await resultOf(FIRST)).toMatchObject({
      outcome: 'error',
      stopReason: 'model_unavailable',
    });
    expect(modelInputOf(FIRST)).toEqual([]);
    expect(await resultOf(SECOND)).toMatchObject({ outcome: 'completed' });
  });
});
