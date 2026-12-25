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
  hookPin,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import {
  mockPublicShellApproval,
  statusOf,
} from './hosted-harness-session-suspension.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import supertest from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HostedHookSession } from './hosted-hook-session.js';
import { HostedMcpSession } from './hosted-mcp-session.js';
import { HostedShellPublisher } from './hosted-shell-publisher.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';

const HOOKS = {
  toolProfile: 'hosted-workspace-files/1',
  hookCatalog: hookPin,
};
const MCP = {
  toolProfile: 'hosted-workspace-mcp/1',
  mcpServers: [
    {
      serverId: 'demo',
      serverRevision: 1,
      definitionDigest: 'a'.repeat(64),
    },
  ],
};
const PLAIN = { toolProfile: 'hosted-workspace-files/1' };

// A draining Harness closes the Hook and MCP owners of an idle Session the way
// idle suspension does, then releases it to the next Harness.
describe('drain release of Hook and MCP Sessions', () => {
  useHostedTextSession();
  beforeEach(() => {
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        this.runtime = {
          bindingId: 'binding',
          generation: '1',
          workspaceGeneration: '1',
        };
      },
    );
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'authorizeLifecycle',
    ).mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'control').mockImplementation(
      async (operation) => ({
        operationId: operation.operationId,
        state: 'settled',
        ...(operation.kind === 'mcp-configure'
          ? {
              catalog: {
                serverId: operation.serverId,
                serverRevision: operation.serverRevision,
                definitionDigest: operation.definitionDigest,
                configRevision: operation.configRevision,
                connectionGeneration: operation.configRevision,
                catalogRevision: operation.configRevision,
                tools: [],
                resources: [],
                prompts: [],
                discovery: {
                  tools: 'complete',
                  resources: 'complete',
                  prompts: 'complete',
                },
              },
            }
          : {}),
      }),
    );
  });

  async function attach(
    server: Server,
    definition: Record<string, unknown>,
    sessionId = SESSION_ID,
  ): Promise<string> {
    const created = await headers(supertest(server).post('/session')).send({
      sessionId,
      sessionScope: 'thread',
      approvalMode: 'yolo',
      managedSessionStore: { ...store(), writerToken: 'a'.repeat(32) },
      harnessPlacement: {
        instanceId: 'pod-a',
        bootId: BOOT_ID,
        placementEpoch: 1,
      },
      ...definition,
    });
    expect(created.status).toBe(200);
    return created.body.clientId as string;
  }

  const drain = (server: Server) =>
    headers(
      supertest(server).post('/internal/hosted-harness/v1/instance:drain'),
    )
      .send({ operationId: randomUUID(), expectedBootId: BOOT_ID })
      .expect(202);

  const instanceState = (server: Server) =>
    (
      server as Server & {
        harnessRegistration: { instanceState: () => string };
      }
    ).harnessRegistration.instanceState();

  const expectReleased = (server: Server, clientId: string) =>
    vi.waitFor(
      async () => {
        expect((await statusOf(server, clientId)).status).toBe(404);
      },
      { timeout: 5000 },
    );

  it.each([
    { name: 'Hooks', definition: HOOKS },
    { name: 'MCP servers', definition: MCP },
  ])(
    'releases an idle Session with $name after closing its owner',
    async ({ definition }) => {
      const order: string[] = [];
      const closeHooks = HostedHookSession.prototype.close;
      vi.spyOn(HostedHookSession.prototype, 'close').mockImplementation(
        async function (this: HostedHookSession, opts) {
          order.push(`hooks:${opts?.terminal}`, ...state.ownershipTransitions);
          return closeHooks.call(this, opts);
        },
      );
      const suspendMcp = HostedMcpSession.prototype.suspend;
      vi.spyOn(HostedMcpSession.prototype, 'suspend').mockImplementation(
        async function (this: HostedMcpSession) {
          order.push('mcp', ...state.ownershipTransitions);
          return suspendMcp.call(this);
        },
      );
      const server = await app(true, 'pod-a');
      const clientId = await attach(server, definition);

      await drain(server);
      await expectReleased(server, clientId);

      // Nothing had stopped the writer when the owner closed.
      expect(order).toEqual([definition === HOOKS ? 'hooks:false' : 'mcp']);
      expect(state.ownershipTransitions).toEqual([
        'quiesce',
        'release',
        'seal',
      ]);
      expect(instanceState(server)).toBe('DRAINED');
    },
  );

  it.each([
    {
      name: 'a pending Hook operation',
      definition: HOOKS,
      busy: () =>
        vi
          .spyOn(HostedHookSession.prototype, 'hasPendingOperations', 'get')
          .mockReturnValue(true),
    },
    {
      name: 'a pending MCP operation',
      definition: MCP,
      busy: () =>
        vi
          .spyOn(HostedMcpSession.prototype, 'hasPendingOperations')
          .mockReturnValue(true),
    },
    {
      name: 'an unsettled MCP configuration',
      definition: MCP,
      busy: () =>
        vi
          .spyOn(
            HostedMcpSession.prototype,
            'hasUnsettledConfigurations',
            'get',
          )
          .mockReturnValue(true),
    },
  ])(
    'keeps a Session with $name until it settles',
    async ({ definition, busy }) => {
      const closeHooks = vi.spyOn(HostedHookSession.prototype, 'close');
      const suspendMcp = vi.spyOn(HostedMcpSession.prototype, 'suspend');
      const server = await app(true, 'pod-a');
      const clientId = await attach(server, definition);
      const unsettled = busy();

      await drain(server);
      // The first pass runs with the drain and the second 500 ms later.
      await vi.waitFor(
        () => expect(unsettled.mock.calls.length).toBeGreaterThan(1),
        { timeout: 5000 },
      );

      expect((await statusOf(server, clientId)).status).toBe(200);
      expect(closeHooks).not.toHaveBeenCalled();
      expect(suspendMcp).not.toHaveBeenCalled();
      expect(state.ownershipTransitions).toEqual([]);
      expect(instanceState(server)).toBe('QUIESCING');

      unsettled.mockRestore();
      await expectReleased(server, clientId);
    },
  );

  it('keeps a Session whose owner fails to close and retries it', async () => {
    const closeHooks = HostedHookSession.prototype.close;
    const close = vi
      .spyOn(HostedHookSession.prototype, 'close')
      .mockImplementationOnce(async () => {
        throw new Error('Broker unavailable');
      })
      .mockImplementation(closeHooks);
    const server = await app(true, 'pod-a');
    const clientId = await attach(server, HOOKS);

    await drain(server);
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(state.ownershipTransitions).toEqual([]);
    const refused = await headers(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({ prompt: [{ type: 'text', text: 'hello' }] });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_harness_quiescing');

    await expectReleased(server, clientId);
    expect(close).toHaveBeenCalledTimes(2);
    expect(state.ownershipReleases).toHaveLength(1);
  });

  it('does not close the owners again when only the placement release fails', async () => {
    const close = vi.spyOn(HostedHookSession.prototype, 'close');
    state.ownershipReleaseFault = async (_request, attempt) => {
      if (attempt === 1) throw new Error('Store unavailable');
    };
    const server = await app(true, 'pod-a');
    const clientId = await attach(server, HOOKS);

    await drain(server);
    await expectReleased(server, clientId);

    expect(close).toHaveBeenCalledTimes(1);
    expect(state.ownershipReleases).toHaveLength(2);
    expect(state.ownershipReleases[1]).toEqual(state.ownershipReleases[0]);
  });

  it('releases other Sessions while one owner is still closing', async () => {
    let finish!: () => void;
    const closing = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const close = vi
      .spyOn(HostedHookSession.prototype, 'close')
      .mockReturnValue(closing);
    const server = await app(true, 'pod-a');
    const slow = await attach(server, HOOKS);
    const otherId = '33333333-3333-4333-8333-333333333333';
    const other = await attach(server, PLAIN, otherId);
    const lateId = '44444444-4444-4444-8444-444444444444';
    const late = await attach(server, MCP, lateId);
    const unsettled = vi
      .spyOn(HostedMcpSession.prototype, 'hasPendingOperations')
      .mockReturnValue(true);
    const detached = (id: string, clientId: string) =>
      vi.waitFor(
        async () => {
          const status = await headers(
            supertest(server).get(`/session/${id}/status`),
          ).set('X-Qwen-Client-Id', clientId);
          expect(status.status).toBe(404);
        },
        { timeout: 5000 },
      );

    await drain(server);
    await detached(otherId, other);
    // Work that settles only now is not held up by the owner still closing.
    unsettled.mockRestore();
    await detached(lateId, late);
    expect(close).toHaveBeenCalledTimes(1);
    expect((await statusOf(server, slow)).status).toBe(200);

    finish();
    await expectReleased(server, slow);
  });

  it('releases an idle Session that ran a Shell after closing its publisher', async () => {
    const toolProfile = 'hosted-workspace-shell/1';
    await mockPublicShellApproval(false, true);
    const order: string[] = [];
    const register = vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'registerPublisher',
    );
    const close = HostedShellPublisher.prototype.close;
    vi.spyOn(HostedShellPublisher.prototype, 'close').mockImplementation(
      async function (this: HostedShellPublisher) {
        order.push('publisher', ...state.ownershipTransitions);
        return close.call(this);
      },
    );
    const server = await app(true, 'pod-a', true, undefined, undefined, [
      toolProfile,
    ]);
    const clientId = await attach(server, { toolProfile });
    const prompt = [{ type: 'text', text: 'touch notes' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await vi.waitFor(async () => {
      expect(register).toHaveBeenCalled();
      expect((await statusOf(server, clientId)).body.hasActivePrompt).toBe(
        false,
      );
    });

    await drain(server);
    await expectReleased(server, clientId);

    expect(order).toEqual(['publisher']);
    expect(state.ownershipTransitions).toEqual(['quiesce', 'release', 'seal']);
    expect(instanceState(server)).toBe('DRAINED');
  });

  it('releases a public Shell Session with MCP on lifecycle protocol 1', async () => {
    const toolProfile = 'hosted-workspace-shell/3';
    const suspendMcp = vi.spyOn(HostedMcpSession.prototype, 'suspend');
    const server = await app(true, 'pod-a', true, undefined, undefined, [
      toolProfile,
    ]);
    const clientId = await attach(server, { ...MCP, toolProfile });

    await drain(server);
    await expectReleased(server, clientId);

    expect(suspendMcp).toHaveBeenCalledOnce();
    expect(state.ownershipTransitions).toEqual(['quiesce', 'release', 'seal']);
  });
});
