/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { ManagedHookCatalog } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { HostedChildRunSession } from './hosted-child-run-session.js';
import { statsOf } from './hosted-harness-session-suspension.test-helper.js';
import { hostedConfigScopedOwnerId } from './hosted-hook-session.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';
import { MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import {
  SESSION_ID,
  app,
  headers,
  hookPin,
  state,
  store,
} from './hosted-harness-session.test-helper.js';
import {
  useToolApprovals,
  waitFor,
} from './hosted-harness-session-approvals.test-helper.js';

function hookWorkspace() {
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'capabilityDigest',
    'get',
  ).mockReturnValue(MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST);
  // A Broker that refuses to re-acquire a terminally released owner, exactly
  // as acquireNewSession refuses any non-ACQUIRING row. The released set is
  // the durable RELEASED tombstone: it survives the reload.
  const releasedOwners = new Set<string>();
  const acquiredOwners: string[] = [];
  const runtime = {
    bindingId: 'binding',
    generation: '1',
    workspaceGeneration: '1',
  };
  vi.mocked(HostedWorkspaceBroker.prototype.warm).mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      this.runtime = runtime;
    },
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      acquiredOwners.push(this.runtimeSessionId);
      if (releasedOwners.has(this.runtimeSessionId))
        throw new HostedWorkspaceBrokerRejection(
          409,
          'runtime_session_not_acquirable',
        );
      this.runtime = runtime;
    },
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      releasedOwners.add(this.runtimeSessionId);
    },
  );

  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'listStagedDeliveries',
  ).mockResolvedValue({ entries: [], givenUp: [] });
  const catalog: ManagedHookCatalog = {
    ...hookPin,
    hooks: [
      {
        hookId: 'Notification',
        eventName: HookEventName.Notification,
        sequential: false,
        async: false,
        failClosed: true,
        onceKey: null,
        config: { type: 'command' },
      },
    ],
  };
  vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
    async (operation) => {
      if (operation.kind === 'hook-catalog')
        return {
          operationId: operation.operationId,
          state: 'settled',
          catalog,
        };
      return {
        operationId: operation.operationId,
        state: 'settled',
        result: {
          success: true,
          outcome: 'success',
          duration: 0,
          output: { hookSpecificOutput: { additionalContext: 'checked' } },
        },
      };
    },
  );
  const runtimeStates = new Map<string, string>();
  let currentRevision = 0;
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'extensionControl',
  ).mockImplementation(async (operation) => {
    const common = {
      operationId: operation.operationId,
      executionMode: 'linux-cgroup',
    };
    if (operation.kind === 'extension-prepare') {
      runtimeStates.set(operation.operationId, 'prepared');
      currentRevision = operation.expectedRevision + 1;
      return {
        ...common,
        state: 'prepared',
        expectedRevision: operation.expectedRevision,
        revision: currentRevision,
        packages: operation.extensions.map((pin) => ({
          pin,
          assetRoot: `extension://${pin.extensionId}/`,
          contributions: {
            skills: [],
            commands: [],
            agents: [],
            context: [],
            mcpServers: {},
            hooks: {},
            settings: [],
          },
        })),
        mcpServers: [],
        hookCatalog: hookPin,
      };
    }
    if (operation.kind === 'extension-activate')
      runtimeStates.set(operation.operationId, 'active');
    return {
      ...common,
      state: runtimeStates.get(operation.operationId),
      revision: currentRevision,
    };
  });
  const selection = {
    operationId: randomUUID(),
    actorKey: 'a'.repeat(64),
    expectedRevision: 0,
    extensions: [
      {
        extensionId: 'sample',
        packageRevision: 1,
        packageDigest: 'b'.repeat(64),
      },
    ],
  };
  const definition = {
    managedSessionStore: store(),
    toolProfile: 'hosted-workspace-shell/1',
    publicChildAgentsVersion: 1,
    agentDefinition: {
      agentId: `agent_${'c'.repeat(32)}`,
      revision: '1',
      digest: 'd'.repeat(64),
    },
    initialSelection: selection,
    captureBytes: 1024 * 1024,
    approvalMode: 'yolo',
  };
  return { definition, releasedOwners, acquiredOwners };
}

describe('non-terminal Hook detach', () => {
  useToolApprovals();

  it.each([
    'no background Shell',
    'live background Shell',
    'unconfirmed drain and handback',
    'natural exit before idle suspension',
    'background hold restored on reload',
    'only the background owner ID restored on reload',
  ] as const)(
    'hands back the claim and reloads the same Hook owner (%s)',
    async (scenario) => {
      const suspends = scenario === 'natural exit before idle suspension';
      const restored = scenario === 'background hold restored on reload';
      const restoredIdOnly =
        scenario === 'only the background owner ID restored on reload';
      const retries = scenario === 'unconfirmed drain and handback';
      const promptId = randomUUID();
      const background =
        scenario === 'live background Shell' || retries || suspends;
      const { definition, releasedOwners, acquiredOwners } = hookWorkspace();
      const owner = hostedConfigScopedOwnerId(
        { tenantId: 'tenant', workspaceId: 'workspace', sessionId: SESSION_ID },
        1,
      );
      let liveOwner: string | undefined;
      const claim = 'detach-claim';
      const mountClaim = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'mountClaim')
        .mockReturnValue(claim);
      const handbacks: string[] = [];
      let loseHandbackReply = retries;
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'releaseMount',
      ).mockImplementation(async function (
        this: HostedWorkspaceBroker,
        mountClaimId,
      ) {
        if (this.runtimeSessionId === liveOwner)
          throw new HostedWorkspaceBrokerRejection(409, 'runtime_session_busy');
        expect(mountClaimId).toBe(claim);
        handbacks.push(this.runtimeSessionId);
        if (loseHandbackReply) {
          loseHandbackReply = false;
          throw new Error('Mount handback reply lost');
        }
      });
      const drains: string[] = [];
      let refuseDrain = retries;
      const stoppedOwners: string[] = [];
      const fetch = globalThis.fetch;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
        if (String(url).endsWith(':drain')) {
          const request = JSON.parse(String(options?.body)) as {
            runtimeSessionId: string;
            mountClaimId: string;
            harnessSessionId: string;
            protocolVersion: number;
          };
          expect(new URL(String(url)).pathname).toBe(
            '/internal/runtime-broker/v1/tool-sessions/' + owner + ':drain',
          );
          expect(request).toMatchObject({
            runtimeSessionId: owner,
            harnessSessionId: SESSION_ID,
            mountClaimId: claim,
          });
          drains.push(request.runtimeSessionId);
          if (refuseDrain) {
            refuseDrain = false;
            return Response.json(
              { code: 'runtime_session_busy' },
              { status: 409 },
            );
          }
          if (liveOwner !== undefined) {
            expect(liveOwner).toBe(owner);
            stoppedOwners.push(liveOwner);
            liveOwner = undefined;
          }
          return Response.json({ ...request, drained: true });
        }
        return fetch(url, options);
      });

      const server = await app(
        true,
        undefined,
        true,
        suspends ? { idleSuspendMs: 2_000 } : undefined,
      );
      const created = await headers(supertest(server).post('/session'))
        .send({ ...definition, sessionId: SESSION_ID, sessionScope: 'thread' })
        .expect(200);
      const clientId = created.body.clientId as string;
      const authorize = (request: supertest.Test) =>
        headers(request).set('X-Qwen-Client-Id', clientId);
      const fireHook = (
        server: Awaited<ReturnType<typeof app>>,
        clientId: string,
      ) =>
        headers(
          supertest(server).post(`/session/${SESSION_ID}/hooks/operations`),
        )
          .set('X-Qwen-Client-Id', clientId)
          .send({
            operationId: randomUUID(),
            event: 'Notification',
            input: { message: 'ready', notification_type: 'test' },
          });
      await fireHook(server, clientId).expect(200);
      expect(acquiredOwners).toContain(owner);
      expect(releasedOwners.has(owner)).toBe(false);

      if (background) {
        const attach = vi.spyOn(HostedChildRunSession.prototype, 'attach');
        vi.spyOn(
          HostedWorkspaceBroker.prototype,
          'prepareV3',
        ).mockResolvedValue({
          executionCallId: randomUUID(),
          runtimeBindingId: 'binding',
          bindingGeneration: '1',
        });
        vi.spyOn(
          HostedWorkspaceBroker.prototype,
          'registerPublisher',
        ).mockResolvedValue('1');
        vi.spyOn(
          HostedWorkspaceBroker.prototype,
          'acknowledgeV3',
        ).mockResolvedValue();
        state.publicationRequest.mockImplementation(
          async (_resources, route) => {
            if (route === '/grants') return { state: 'OPEN' };
            throw Error('Unexpected publication route ' + route);
          },
        );
        vi.spyOn(
          HostedWorkspaceBroker.prototype,
          'executeV3',
        ).mockImplementation(async function (this: HostedWorkspaceBroker) {
          liveOwner = this.runtimeSessionId;
          return {
            executionStatus: 'success',
            responseParts: [
              {
                text: 'Background shell started under unit qwen-bg-rt. It keeps running after this result and holds its Runtime until it exits; read its status and output through the task surface.',
              },
            ],
            capture: {
              captureStatus: 'detached',
              captureReason: null,
              manifest: null,
              previewTruncated: false,
              deliveryStatus: 'pending',
            },
          };
        });
        state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
          const call = {
            name: 'run_shell_command',
            callId: 'background-shell',
            args: { command: 'sleep 60', is_background: true },
            isClientInitiated: false,
            prompt_id: promptId,
          };
          await toolTurn!.execute(
            [call],
            [
              {
                functionCall: {
                  id: call.callId,
                  name: call.name,
                  args: call.args,
                },
              },
            ],
            'test-model',
            signal,
          );
          await toolTurn!.consumeResults();
          return { text: 'done', model: 'test-model' };
        });
        const prompt = [{ type: 'text', text: 'start a background Shell' }];
        await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
          .send({
            prompt,
            promptId,
            payloadDigest:
              'sha256:' +
              createHash('sha256').update(JSON.stringify(prompt)).digest('hex'),
          })
          .expect(202);
        await waitFor(async () => {
          const status = await authorize(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          );
          expect(status.body).toMatchObject({
            hasActivePrompt: false,
            recoveryBlocked: false,
          });
        });
        expect(liveOwner).toBe(owner);
        if (suspends) {
          expect(attach).toHaveBeenCalledOnce();
          const childRuns = attach.mock.contexts[0] as HostedChildRunSession;
          const [shellId] = attach.mock.calls[0]!;
          await childRuns.settleExited(shellId, {
            exitCode: 0,
            exitSignal: null,
          });
          liveOwner = undefined;
        }
      }

      const detach = () =>
        authorize(supertest(server).post(`/session/${SESSION_ID}/detach`));
      if (retries) {
        await detach()
          .expect(503)
          .expect(({ body }) =>
            expect(body.code).toBe('hosted_hook_recovery_required'),
          );
        expect(liveOwner).toBe(owner);
        expect(handbacks).toEqual([]);
        await detach()
          .expect(503)
          .expect(({ body }) =>
            expect(body.code).toBe('hosted_hook_recovery_required'),
          );
        expect(stoppedOwners).toEqual([owner]);
        expect(handbacks).toEqual([owner]);
      }
      if (suspends) {
        await vi.waitFor(
          () => expect(statsOf(server).cleanSuspensions).toBe(1),
          { timeout: 10_000 },
        );
      } else {
        const result = await detach();
        if (result.status !== 204) {
          // Let the Harness close its publisher if the regression returns.
          liveOwner = undefined;
          await detach();
        }
        expect(result.status).toBe(204);
      }
      if (retries) expect(handbacks).toEqual([owner, owner]);
      expect(liveOwner).toBeUndefined();
      expect(drains).toEqual(
        retries
          ? [owner, owner, owner]
          : background && !suspends
            ? [owner]
            : [],
      );
      expect(stoppedOwners).toEqual(background && !suspends ? [owner] : []);
      expect(handbacks).toContain(owner);
      expect(releasedOwners.has(owner)).toBe(false);

      acquiredOwners.length = 0;
      if (restoredIdOnly) mountClaim.mockReturnValue(undefined);
      if (restored || restoredIdOnly) {
        liveOwner = owner;
        vi.spyOn(
          HostedWorkspaceBroker.prototype,
          'activeHoldRuntimeSessionIds',
        ).mockResolvedValue([owner]);
      }
      const reloaded = await app(true);
      const loaded = await headers(
        supertest(reloaded).post(`/session/${SESSION_ID}/load`),
      )
        .send(definition)
        .expect(200);
      const detachReloaded = () =>
        headers(supertest(reloaded).post(`/session/${SESSION_ID}/detach`)).set(
          'X-Qwen-Client-Id',
          loaded.body.clientId as string,
        );
      if (restoredIdOnly) {
        await detachReloaded().expect(204);
        expect(drains).toEqual([]);
        expect(liveOwner).toBe(owner);
        expect(releasedOwners.has(owner)).toBe(false);
        return;
      }
      const control = vi.mocked(HostedWorkspaceBroker.prototype.hookControl);
      control.mockClear();
      await fireHook(reloaded, loaded.body.clientId as string).expect(200);
      const fired = control.mock.calls.findIndex(
        ([call]) => call.kind === 'hook-execute',
      );
      expect(fired).toBeGreaterThanOrEqual(0);
      expect(
        (control.mock.contexts[fired] as HostedWorkspaceBroker)
          .runtimeSessionId,
      ).toBe(owner);
      expect(acquiredOwners).toContain(owner);
      await detachReloaded().expect(204);
      if (restored) {
        expect(drains).toEqual([owner]);
        expect(liveOwner).toBeUndefined();
        expect(releasedOwners.has(owner)).toBe(false);
      }
    },
  );
});
