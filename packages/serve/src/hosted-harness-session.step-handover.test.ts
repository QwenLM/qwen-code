/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BOOT_ID,
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import {
  mockApprovalTurn,
  statusOf,
} from './hosted-harness-session-suspension.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import supertest from 'supertest';
import {
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { ManagedTurnSettings } from '@qwen-code/qwen-code-core/managed-runtime/managed-turn-settings.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';

const FILE_PROFILE = 'hosted-workspace-files/1';
const TURN_ID = 'turn_step';

// A draining Harness gives a running Turn to another Harness between its saved
// tool results and its next model request.
describe('step hand-over of a running Turn', () => {
  useHostedTextSession();

  let toolsDone: () => void;
  let atTools: Promise<void>;
  let executing: () => void;
  let finished: Promise<void>;
  let continued: ReturnType<typeof vi.fn>;
  let beforeBoundary: (() => void) | undefined;

  const nextStep = () => {
    atTools = new Promise((resolve) => (executing = resolve));
    finished = new Promise((resolve) => (toolsDone = resolve));
  };

  beforeEach(() => {
    state.wakeDispatch = true;
    state.suspensionPlacementRelease = true;
    state.stepHandOver = true;
    mockApprovalTurn();
    nextStep();
    continued = vi.fn();
    beforeBoundary = undefined;
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockImplementation(
      async () => {
        executing();
        await finished;
        return {
          executionStatus: 'success',
          responseParts: [{ text: 'written' }],
        } as never;
      },
    );
    settings.length = 0;
    state.model.mockImplementation(async ({ toolTurn, signal, ...input }) => {
      settings.push({
        text: input.hostInstructions,
        skills: input.skills?.entries().map(({ name }) => name),
        ...(toolTurn as unknown as { turnSettings: ManagedTurnSettings })
          .turnSettings,
      });
      if (input.resumeFromToolResults) await toolTurn!.consumeResults();
      const callId = randomUUID();
      const args = { file_path: 'notes.txt', content: 'hello' };
      await toolTurn!.execute(
        [
          {
            name: 'write_file',
            callId,
            args,
            isClientInitiated: false,
            prompt_id: PROMPT_ID,
          },
        ],
        [{ functionCall: { id: callId, name: 'write_file', args } }],
        'test-model',
        signal,
      );
      beforeBoundary?.();
      await input.stepBoundary!();
      signal.throwIfAborted();
      continued();
      await toolTurn!.consumeResults();
      return { text: 'done', model: 'test-model' };
    });
    return () => {
      state.wakeDispatch = false;
    };
  });

  const shellEnvironment = { PROJECT_ID: 'alpha', REGION: null };
  const agentDefinition = {
    agentId: `agent_${'a'.repeat(32)}`,
    revision: '1',
    digest: 'b'.repeat(64),
  };
  let hostInstructionsRef: ManagedSessionDurableRef;
  const settings: unknown[] = [];
  const placed = (placementEpoch: number) => ({
    managedSessionStore: { ...store(), writerToken: 'a'.repeat(32) },
    harnessPlacement: { instanceId: 'pod-a', bootId: BOOT_ID, placementEpoch },
  });

  async function startTurn(server: Server, ingest = true): Promise<string> {
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    const skillsRef = await resources.publish(
      'managed-agent-skills',
      Buffer.from(
        JSON.stringify(
          ['review', 'export'].map((name) => ({
            name,
            description: name,
            body: name,
          })),
        ),
      ),
    );
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        toolProfile: FILE_PROFILE,
        approvalMode: 'yolo',
        agentDefinition: { ...agentDefinition, skillsRef },
        ...placed(1),
      })
      .expect(200);
    const clientId = created.body.clientId as string;
    hostInstructionsRef = await resources.publish(
      'managed-host-instructions',
      Buffer.from('ALPHA_RULES'),
    );
    const prompt = [{ type: 'text', text: 'write notes' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        shellEnvironment,
        hostInstructionsRef,
        disabledSkills: ['export'],
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        ...(ingest
          ? { eventDelivery: { mode: 'ingest', turnId: TURN_ID } }
          : {}),
      })
      .expect(202);
    await atTools;
    return clientId;
  }

  const drain = (server: Server) =>
    headers(
      supertest(server).post('/internal/hosted-harness/v1/instance:drain'),
    )
      .send({ operationId: randomUUID(), expectedBootId: BOOT_ID })
      .expect(202);

  const expectReleased = (server: Server, clientId: string) =>
    vi.waitFor(
      async () => {
        expect((await statusOf(server, clientId)).status).toBe(404);
      },
      { timeout: 5000 },
    );

  const handedOver = ['quiesce', 'seal', 'ingest:handed_over', 'release'];

  it('gives the Turn away after its current step, and again on the next Harness', async () => {
    const first = await app(true, 'pod-a');
    const clientId = await startTurn(first);
    await drain(first);
    expect((await statusOf(first, clientId)).status).toBe(200);

    toolsDone();
    await expectReleased(first, clientId);

    expect(continued).not.toHaveBeenCalled();
    expect(state.ownershipTransitions).toEqual(handedOver);
    expect(state.ingestRequests.at(-1)).toMatchObject({
      turnId: TURN_ID,
      promptId: PROMPT_ID,
      end: 'handed_over',
    });
    // The Turn needs a dispatch, not an answer or a wake.
    expect(state.wakeStamps).toEqual([{ pending: false, dueAt: 0 }]);

    const second = await app(true, 'pod-a');
    const loaded = await headers(
      supertest(second).post(`/session/${SESSION_ID}/load`),
    )
      .send({
        toolProfile: FILE_PROFILE,
        agentDefinition,
        driveRuntimeRecovery: true,
        ...placed(2),
      })
      .expect(200);
    const recovery = loaded.body._meta['qwen.daemon.managedRuntimeRecovery'];
    expect(recovery.phase).toBe('results_ready');
    const nextClientId = loaded.body.clientId as string;
    state.ownershipTransitions.length = 0;
    await headers(supertest(second).post(`/session/${SESSION_ID}/events/push`))
      .set('X-Qwen-Client-Id', nextClientId)
      .send({
        turnId: TURN_ID,
        promptId: PROMPT_ID,
        eventEpoch: loaded.body.eventEpoch,
        afterSequence: 0,
      })
      .expect(202);
    nextStep();
    await headers(
      supertest(second).post(`/session/${SESSION_ID}/managed-runtime/continue`),
    )
      .set('X-Qwen-Client-Id', nextClientId)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recovery.checkpointId,
        activationId: recovery.activationId,
      })
      .expect(200);
    await atTools;
    await drain(second);
    toolsDone();
    await expectReleased(second, nextClientId);
    expect(continued).not.toHaveBeenCalled();
    expect(state.ownershipTransitions).toEqual(handedOver);
    const own = {
      text: 'ALPHA_RULES',
      skills: ['review'],
      shellEnvironment,
      hostInstructionsRef,
      disabledSkills: ['export'],
    };
    expect(settings).toEqual([own, own]);
  });

  it.each([
    { name: 'the Harness does not drain', drains: false },
    {
      name: 'the control plane cannot take the Turn',
      setUp: () => {
        state.stepHandOver = false;
      },
    },
    { name: 'the Harness does not push the events itself', ingest: false },
  ])(
    'keeps the Turn when $name',
    async ({ drains = true, setUp, ingest = true }) => {
      setUp?.();
      const server = await app(true, 'pod-a');
      const clientId = await startTurn(server, ingest);
      if (drains) await drain(server);

      toolsDone();
      await vi.waitFor(() => expect(continued).toHaveBeenCalledOnce(), {
        timeout: 5000,
      });

      if (drains) await expectReleased(server, clientId);
      expect(state.ownershipTransitions).not.toContain('ingest:handed_over');
    },
  );

  it('keeps the Turn when the Store read of the hand-over fails', async () => {
    const server = await app(true, 'pod-a');
    const clientId = await startTurn(server);
    await drain(server);
    let read: MockInstance | undefined;
    beforeBoundary = () => {
      read = vi
        .spyOn(
          LocalManagedSessionAuthority.prototype,
          'harnessRunAuthorization',
        )
        .mockRejectedValueOnce(new Error('store unavailable'));
    };

    toolsDone();
    await vi.waitFor(() => expect(continued).toHaveBeenCalledOnce(), {
      timeout: 5000,
    });

    expect(read).toHaveBeenCalled();
    await expectReleased(server, clientId);
    expect(state.ownershipTransitions).not.toContain('ingest:handed_over');
  });

  it('cancels a Turn instead of handing it over', async () => {
    const server = await app(true, 'pod-a');
    const clientId = await startTurn(server);
    await drain(server);
    await headers(supertest(server).post(`/session/${SESSION_ID}/cancel`))
      .set('X-Qwen-Client-Id', clientId)
      .send({ promptId: PROMPT_ID })
      .expect((response) => expect(response.status).toBeLessThan(300));

    toolsDone();
    await expectReleased(server, clientId);
    expect(continued).not.toHaveBeenCalled();
    expect(state.ownershipTransitions).not.toContain('ingest:handed_over');
  });
});
