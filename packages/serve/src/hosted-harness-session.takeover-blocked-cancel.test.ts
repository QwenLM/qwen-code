/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  PROMPT_ID,
  SESSION_ID,
  headers,
  settleTimeoutMs,
  store,
} from './hosted-harness-session.test-helper.js';
import {
  FILE_PROFILE,
  parkToolTurn,
  useRuntimeTakeover,
} from './hosted-harness-session-takeover.test-helper.js';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';

describe('Hosted Harness cancel of a Turn its own run left blocked', () => {
  useRuntimeTakeover();

  async function blockedTurn() {
    const { server, clientId } = await parkToolTurn(
      true,
      FILE_PROFILE,
      true,
      new HostedWorkspaceBrokerRejection(
        409,
        'runtime_broker_execution_unknown',
      ),
    );
    const load = async (cancellation: boolean, drive = false) => {
      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      ).send({
        managedSessionStore: store(),
        toolProfile: FILE_PROFILE,
        ...(drive
          ? { driveRuntimeRecovery: true }
          : { passiveManagedRuntimeRecovery: true }),
        ...(cancellation ? { cancellationTakeover: true } : {}),
      });
      expect(loaded.status).toBe(200);
      return loaded.body._meta['qwen.daemon.managedRuntimeRecovery'] as {
        phase: string;
        checkpointId: string;
        activationId: string;
      };
    };
    return {
      load,
      cancel: ({
        checkpointId,
        activationId,
      }: Awaited<ReturnType<typeof load>>) =>
        headers(
          supertest(server).post(
            `/session/${SESSION_ID}/managed-runtime/cancel`,
          ),
        )
          .set('X-Qwen-Client-Id', clientId)
          .send({ promptId: PROMPT_ID, checkpointId, activationId }),
      status: async () =>
        (
          await headers(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          ).set('X-Qwen-Client-Id', clientId)
        ).body,
    };
  }

  it('settles once the Broker has given the call up', async () => {
    const turn = await blockedTurn();
    const state = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValue({ state: 'unknown' });
    const refused = await turn.cancel(await turn.load(true));
    expect(refused.status).toBe(409);
    expect(refused.body.reason).toBe('turn_blocked');

    state.mockResolvedValue({ state: 'abandoned' });
    const cancelled = await turn.cancel(await turn.load(true));
    expect(cancelled.status).toBe(200);
    await vi.waitFor(
      async () =>
        expect(await turn.status()).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: false,
        }),
      { timeout: settleTimeoutMs() },
    );
  });

  it('settles once every result has arrived', async () => {
    const turn = await blockedTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'written' }],
    } as never);
    expect((await turn.load(false, true)).phase).toBe('results_ready');
    expect(await turn.status()).toMatchObject({ recoveryBlocked: true });

    const recovery = await turn.load(true);
    expect(recovery.phase).toBe('results_ready');
    expect((await turn.cancel(recovery)).status).toBe(200);
    await vi.waitFor(
      async () =>
        expect(await turn.status()).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: false,
        }),
      { timeout: settleTimeoutMs() },
    );
  });

  it('stays blocked when the load was not for a cancellation', async () => {
    const turn = await blockedTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'abandoned',
    });
    const refused = await turn.cancel(await turn.load(false));
    expect(refused.status).toBe(409);
    expect(refused.body.reason).toBe('turn_blocked');
  });
});
