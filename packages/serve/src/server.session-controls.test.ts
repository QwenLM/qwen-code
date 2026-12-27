/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  baseOpts,
  nonTrustedEmbedOpts,
  WS_BOUND,
  WS_DIFFERENT,
} from './__tests__/server-test-fixture.js';
import { createServer } from 'node:http';
import { type AddressInfo } from 'node:net';
import { describe, it, expect, vi } from 'vitest';
import { TrustGateError } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { BTW_MAX_INPUT_LENGTH } from '@qwen-code/qwen-code-core/utils/btwUtils.js';
import {
  InvalidClientIdError,
  SessionShellClientRequiredError,
  SessionShellDisabledError,
  SessionNotFoundError,
} from './acp-session-bridge.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import { type ServeOptions } from './types.js';
import { createWorkspaceRegistry } from './workspace-registry.js';
import { getSseOccupancy } from './sse-occupancy.js';

describe('createServeApp', () => {
  describe('POST /session/:id/model', () => {
    it('200 with the agent response on success', async () => {
      const bridge = fakeBridge({
        setModelImpl: async () => ({ _meta: { applied: true } }),
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/model')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ modelId: 'qwen3-coder', sessionId: 'spoofed-B' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ _meta: { applied: true } });
      expect(bridge.setModelCalls).toHaveLength(1);
      expect(bridge.setModelCalls[0]?.sessionId).toBe('session-A');
      expect(bridge.setModelCalls[0]?.req.sessionId).toBe('session-A');
      expect(bridge.setModelCalls[0]?.req.modelId).toBe('qwen3-coder');
    });

    it('only accepts an empty selector for intent cancellation', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      for (const id of [null, '', 'intent']) {
        const res = await request(app)
          .post('/session/session-A/model')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ modelId: '', _meta: { cancelPendingModel: id } });
        expect(res.status).toBe(id ? 200 : 400);
      }
      expect(bridge.setModelCalls).toHaveLength(1);
      expect(bridge.setModelCalls[0]?.req._meta).toMatchObject({
        cancelPendingModel: 'intent',
      });
    });

    it('rejects malformed cancelPendingModel values and mixed selector/cancel requests', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      for (const body of [
        { modelId: 'qwen3-coder', _meta: { cancelPendingModel: null } },
        { modelId: 'qwen3-coder', _meta: { cancelPendingModel: '' } },
        { modelId: 'qwen3-coder', _meta: { cancelPendingModel: false } },
        { modelId: 'qwen3-coder', _meta: { cancelPendingModel: 0 } },
        { modelId: 'qwen3-coder', _meta: { cancelPendingModel: 'intent' } },
        { modelId: '', _meta: { cancelPendingModel: false } },
        { modelId: 'qwen3-coder', _meta: { modelAtTurnBoundary: 'true' } },
        { modelId: 'qwen3-coder', _meta: 'bad' },
        { modelId: 'qwen3-coder', _meta: [] },
        { modelId: 'qwen3-coder', _meta: { qwenModelSwitchGuard: 123 } },
        { modelId: 'qwen3-coder', _meta: { qwenModelSwitchGuard: '' } },
        {
          modelId: 'qwen3-coder',
          _meta: { qwenModelSwitchGuard: 'token', modelAtTurnBoundary: true },
        },
        {
          modelId: '',
          _meta: {
            qwenModelSwitchGuard: 'token',
            cancelPendingModel: 'intent',
          },
        },
      ]) {
        const res = await request(app)
          .post('/session/session-A/model')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send(body);
        expect(res.status).toBe(400);
      }
      expect(bridge.setModelCalls).toHaveLength(0);

      const res = await request(app)
        .post('/session/session-A/model')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          modelId: 'qwen3-coder',
          _meta: {
            modelAtTurnBoundary: true,
            'qwen.session.modelPersistDefault': false,
          },
        });
      expect(res.status).toBe(200);
      expect(bridge.setModelCalls[0]?.req._meta).toMatchObject({
        modelAtTurnBoundary: true,
        'qwen.session.modelPersistDefault': false,
      });
    });

    it('passes client identity context into bridge.setSessionModel', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/model')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ modelId: 'qwen3-coder' });
      expect(res.status).toBe(200);
      expect(bridge.setModelCalls[0]?.context).toEqual({
        clientId: 'client-1',
      });
    });

    it('400 when modelId is missing', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/model')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});
      expect(res.status).toBe(400);
      expect(bridge.setModelCalls).toHaveLength(0);
    });

    it('400 when modelId is not a non-empty string', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/model')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ modelId: '' });
      expect(res.status).toBe(400);
      expect(bridge.setModelCalls).toHaveLength(0);
    });

    it('404 when bridge reports unknown session', async () => {
      const bridge = fakeBridge({
        setModelImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/missing/model')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ modelId: 'qwen3-coder' });
      expect(res.status).toBe(404);
      expect(res.body.sessionId).toBe('missing');
    });
  });

  describe('POST /session/:id/config-option', () => {
    it('uses the trusted live owner for Workflow mode when the primary is untrusted', async () => {
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge({
        summaryImpl: (sessionId) => {
          if (sessionId !== 's-secondary')
            throw new SessionNotFoundError(sessionId);
          return {
            sessionId,
            workspaceCwd: WS_DIFFERENT,
            createdAt: '2026-10-25T00:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
          };
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        {
          workspaceRegistry: createWorkspaceRegistry([
            makeWorkspaceRuntimeForTest({
              workspaceId: 'primary-id',
              workspaceCwd: WS_BOUND,
              primary: true,
              trusted: false,
              bridge: primaryBridge,
            }),
            makeWorkspaceRuntimeForTest({
              workspaceId: 'secondary-id',
              workspaceCwd: WS_DIFFERENT,
              primary: false,
              trusted: true,
              bridge: secondaryBridge,
            }),
          ]),
        },
      );
      const res = await request(app)
        .post('/session/s-secondary/config-option')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ configId: 'workflow_mode', value: 'on' });
      expect(res.status).toBe(200);
      expect(res.body.persisted).toBe(true);
      expect(primaryBridge.setConfigOptionCalls).toHaveLength(0);
      expect(secondaryBridge.setConfigOptionCalls).toEqual([
        {
          sessionId: 's-secondary',
          req: {
            sessionId: 's-secondary',
            configId: 'workflow_mode',
            value: 'on',
          },
          context: { clientId: 'client-1' },
        },
      ]);
    });

    it.each([false, true])(
      'shapes Workflow mode state and pushes for owner trust %s without blocking reasoning',
      async (trusted) => {
        const configOptions = [
          { id: 'model', currentValue: 'qwen' },
          {
            id: 'workflow_mode',
            currentValue: 'off',
            _meta: {
              'qwen.workflowMode': { available: false, effective: false },
            },
          },
          { id: 'reasoning_effort', currentValue: 'high' },
        ];
        const update = {
          sessionUpdate: 'config_option_update',
          configOptions,
          _meta: { marker: 'preserved' },
        };
        const event: BridgeEvent = {
          v: 1,
          type: 'session_update',
          data: { sessionId: 'session-A', update },
        };
        const bridge = fakeBridge({
          sessionContextImpl: async (sessionId) => ({
            v: 1,
            sessionId,
            workspaceCwd: WS_BOUND,
            state: { configOptions },
          }),
          loadImpl: async (req) => ({
            sessionId: req.sessionId,
            workspaceCwd: req.workspaceCwd,
            attached: true,
            clientId: 'client-load',
            state: { configOptions },
            compactedReplay: [event],
            lifecycleReplay: [event],
            liveJournal: [event],
          }),
          setConfigOptionImpl: async () => ({ configOptions }),
          async *subscribeImpl() {
            yield event;
          },
        });
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          {
            bridge,
            workspaceRegistry: createWorkspaceRegistry([
              makeWorkspaceRuntimeForTest({
                workspaceId: 'primary-id',
                workspaceCwd: WS_BOUND,
                primary: true,
                trusted,
                bridge,
              }),
            ]),
          },
        );
        const expected = trusted
          ? configOptions
          : [configOptions[0], configOptions[2]];
        const context = await request(app)
          .get('/session/session-A/context')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(context.status).toBe(200);
        expect(context.body.state.configOptions).toEqual(expected);

        const loaded = await request(app)
          .post('/session/session-A/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: WS_BOUND });
        expect(loaded.status).toBe(200);
        expect(loaded.body.state.configOptions).toEqual(expected);
        for (const lane of [
          'compactedReplay',
          'lifecycleReplay',
          'liveJournal',
        ]) {
          expect(loaded.body[lane][0].data.update).toEqual({
            ...update,
            configOptions: expected,
          });
        }

        const changed = await request(app)
          .post('/session/session-A/config-option')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ configId: 'reasoning_effort', value: 'high' });
        expect(changed.status).toBe(200);
        expect(changed.body.configOptions).toEqual(expected);
        expect(bridge.setConfigOptionCalls).toHaveLength(1);

        const events = await request(app)
          .get('/session/session-A/events')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(events.status).toBe(200);
        const frame = events.text
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => JSON.parse(line.slice('data: '.length)) as BridgeEvent)
          .find((candidate) => candidate.type === 'session_update');
        expect(frame?.data).toEqual({
          sessionId: 'session-A',
          update: { ...update, configOptions: expected },
        });
        expect(configOptions).toHaveLength(3);
        expect(update.configOptions).toBe(configOptions);
      },
    );

    it.each(['on', 'off'])(
      'rejects Workflow mode %s for an untrusted primary owner',
      async (value) => {
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          {
            bridge,
            workspaceRegistry: createWorkspaceRegistry([
              makeWorkspaceRuntimeForTest({
                workspaceId: 'primary-id',
                workspaceCwd: WS_BOUND,
                primary: true,
                trusted: false,
                bridge,
              }),
            ]),
          },
        );
        const res = await request(app)
          .post('/session/session-A/config-option')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ configId: 'workflow_mode', value });

        expect(res.status).toBe(403);
        expect(res.body.code).toBe('untrusted_workspace');
        expect(bridge.setConfigOptionCalls).toHaveLength(0);
      },
    );

    it('writes session Workflow mode with the bound client and confirms durable session persistence', async () => {
      const bridge = fakeBridge({
        setConfigOptionImpl: async () => ({
          configOptions: [
            {
              id: 'workflow_mode',
              name: 'Workflow mode',
              type: 'select',
              currentValue: 'off',
              options: [],
              _meta: {
                'qwen.workflowMode': { available: false, effective: false },
              },
            },
          ],
        }),
      });
      const publishSpy = vi.spyOn(bridge, 'publishWorkspaceEvent');
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        primaryWorkspaceTrusted: true,
      });
      const res = await request(app)
        .post('/session/session-A/config-option')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send({
          sessionId: 'spoofed',
          configId: 'workflow_mode',
          value: 'off',
        });
      expect(res.status).toBe(200);
      expect(res.body.persisted).toBe(true);
      expect(res.body.configOptions[0]).toMatchObject({
        id: 'workflow_mode',
        currentValue: 'off',
        _meta: {
          'qwen.workflowMode': { available: false, effective: false },
        },
      });
      expect(publishSpy).not.toHaveBeenCalled();
      expect(bridge.setConfigOptionCalls).toEqual([
        {
          sessionId: 'session-A',
          req: {
            sessionId: 'session-A',
            configId: 'workflow_mode',
            value: 'off',
          },
          context: { clientId: 'client-1' },
        },
      ]);
    });

    it.each([
      { value: true },
      { value: 'invalid' },
      { value: 'on', persist: true },
      { value: 'off', persist: false },
      { value: 'on', persistIfUnset: true },
      { value: 'on', persistModelPreference: true },
    ])('rejects invalid Workflow mode request %j', async (input) => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/config-option')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ configId: 'workflow_mode', ...input });
      expect(res.status).toBe(400);
      expect(bridge.setConfigOptionCalls).toHaveLength(0);
    });

    it.each([
      [{ persist: true }, 'qwenCode/persistReasoningSelection'],
      [{ persistIfUnset: true }, 'qwenCode/seedReasoningDefault'],
      [
        { persistModelPreference: true },
        'qwenCode/persistModelReasoningPreference',
      ],
    ] as const)(
      'routes reasoning with %j to the owner',
      async (options, metadataKey) => {
        const configOptions = [
          {
            id: 'reasoning_effort',
            name: 'Reasoning effort',
            type: 'select' as const,
            currentValue: 'medium',
            options: [{ value: 'medium', name: 'Medium' }],
          },
        ];
        const bridge = fakeBridge({
          setConfigOptionImpl: async () => ({
            configOptions,
            _meta: {
              'qwenCode/reasoningSelectionPersisted': true,
              'qwenCode/reasoningSelectionPersistedScope': 'workspace',
            },
          }),
        });
        const publishSpy = vi.spyOn(bridge, 'publishWorkspaceEvent');
        const app = createServeApp(baseOpts, undefined, {
          bridge,
          primaryWorkspaceTrusted: true,
        });

        const res = await request(app)
          .post('/session/session-A/config-option')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            sessionId: 'spoofed-B',
            configId: 'reasoning_effort',
            value: 'medium',
            ...options,
          });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ configOptions, persisted: true });
        expect(bridge.setConfigOptionCalls).toEqual([
          {
            sessionId: 'session-A',
            req: {
              sessionId: 'session-A',
              configId: 'reasoning_effort',
              value: 'medium',
              _meta: { [metadataKey]: true },
            },
          },
        ]);
        expect(publishSpy).toHaveBeenCalledWith({
          type: 'settings_changed',
          data: {
            key: 'model.preferences',
            value: undefined,
            scope: 'workspace',
          },
        });
      },
    );

    it.each([
      { persist: 'yes' },
      { persistIfUnset: 'yes' },
      { persistModelPreference: 'yes' },
      { persist: true, persistIfUnset: true },
      { persist: true, persistModelPreference: true },
      { persistIfUnset: true, persistModelPreference: true },
    ])('rejects invalid reasoning persistence options %j', async (options) => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session/session-A/config-option')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          configId: 'reasoning_effort',
          value: 'medium',
          ...options,
        });

      expect(res.status).toBe(400);
      expect(bridge.setConfigOptionCalls).toHaveLength(0);
    });

    it('does not trust persistence metadata when persist is omitted', async () => {
      const configOptions = [{ id: 'reasoning_effort' }];
      const bridge = fakeBridge({
        setConfigOptionImpl: async () => ({ configOptions }),
      });
      const publishSpy = vi.spyOn(bridge, 'publishWorkspaceEvent');
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        primaryWorkspaceTrusted: true,
      });

      const res = await request(app)
        .post('/session/session-A/config-option')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          configId: 'reasoning_effort',
          value: 'medium',
          _meta: { 'qwenCode/persistReasoningSelection': true },
        });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ configOptions, persisted: false });
      expect(publishSpy).not.toHaveBeenCalled();
      expect(bridge.setConfigOptionCalls).toEqual([
        {
          sessionId: 'session-A',
          req: {
            sessionId: 'session-A',
            configId: 'reasoning_effort',
            value: 'medium',
          },
        },
      ]);
    });
  });

  describe('POST /session/:id/mod-row', () => {
    const row = {
      component: 'AssistantMessage',
      props: { text: 'Hello', isFirstOfReply: true },
    };

    it("answers with the session's Mods and passes the client on", async () => {
      const bridge = fakeBridge({
        askSessionModRowImpl: async () => ({
          status: 'answered',
          props: { text: '你好', isFirstOfReply: true },
        }),
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/mod-row')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send(row);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        status: 'answered',
        props: { text: '你好', isFirstOfReply: true },
      });
      expect(bridge.askSessionModRowCalls).toEqual([
        { sessionId: 'session-A', row, context: { clientId: 'client-1' } },
      ]);
    });

    it.each([
      {},
      { component: '', props: {} },
      { component: 'AssistantMessage' },
      { component: 'AssistantMessage', props: 'text' },
    ])('400 for a row without a component and props: %j', async (body) => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/mod-row')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send(body);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_mod_row');
      expect(bridge.askSessionModRowCalls).toHaveLength(0);
    });

    it('404 for a session that is not live', async () => {
      const bridge = fakeBridge({
        askSessionModRowImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/missing/mod-row')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send(row);
      expect(res.status).toBe(404);
      expect(res.body.sessionId).toBe('missing');
    });
  });

  describe('POST /session/:id/recap (#4175 follow-up)', () => {
    it('200 with the recap on success and forwards no body', async () => {
      const bridge = fakeBridge({
        generateSessionRecapImpl: async (sessionId) => ({
          sessionId,
          recap:
            'Refactoring the auth retry. Next: regenerate the snapshot tests.',
        }),
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/recap')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send();
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        sessionId: 'session-A',
        recap:
          'Refactoring the auth retry. Next: regenerate the snapshot tests.',
      });
      expect(bridge.generateSessionRecapCalls).toHaveLength(1);
      expect(bridge.generateSessionRecapCalls[0]?.sessionId).toBe('session-A');
      expect(bridge.generateSessionRecapCalls[0]?.context).toBeUndefined();
    });

    it('200 with recap:null is a valid best-effort response', async () => {
      // The core helper `generateSessionRecap` is documented to return
      // `null` when history is too short or the side-query fails. That
      // must surface as a normal 200 — a 5xx here would force daemon
      // clients to special-case "we have no recap yet" as an error.
      const bridge = fakeBridge({
        generateSessionRecapImpl: async (sessionId) => ({
          sessionId,
          recap: null,
        }),
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/recap')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send();
      expect(res.status).toBe(200);
      expect(res.body.recap).toBeNull();
    });

    it('passes client identity context into the bridge', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      await request(app)
        .post('/session/session-A/recap')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ trigger: 'automatic' });
      expect(bridge.generateSessionRecapCalls[0]?.context).toEqual({
        clientId: 'client-1',
        trigger: 'automatic',
      });
      await request(app)
        .post('/session/session-A/recap')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ trigger: 'manual' });
      expect(bridge.generateSessionRecapCalls[1]?.context).toEqual({
        clientId: 'client-1',
      });
    });

    it('404 when bridge throws SessionNotFoundError', async () => {
      const bridge = fakeBridge({
        generateSessionRecapImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/missing/recap')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send();
      expect(res.status).toBe(404);
      expect(res.body.sessionId).toBe('missing');
    });

    it('400 on malformed X-Qwen-Client-Id header', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/recap')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'bad client id with spaces')
        .send();
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_client_id');
      expect(bridge.generateSessionRecapCalls).toHaveLength(0);
    });

    it('non-strict gate: works on no-token loopback default', async () => {
      // Posture mirrors /session/:id/prompt — the route costs tokens
      // but mutates no state, so it should NOT require operators to
      // configure a token. This pins the contract so a future cleanup
      // that mass-flips session-scoped routes to strict catches the
      // regression.
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/recap')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send();
      expect(res.status).toBe(200);
    });
  });

  describe('POST /session/:id/generate', () => {
    it('streams request-scoped generation events as SSE', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session/session-A/generate')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .set('Accept', 'text/event-stream')
        .send({ prompt: 'Translate hello' });

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/event-stream');
      expect(res.text.startsWith(': connected\n\n')).toBe(true);
      expect(res.text).toContain('event: started');
      expect(res.text).toContain('event: thinking');
      expect(res.text).toContain('event: delta');
      expect(res.text).toContain('"text":"generated"');
      expect(res.text).toContain('event: done');
      expect(bridge.generateSessionContentCalls).toEqual([
        {
          sessionId: 'session-A',
          prompt: 'Translate hello',
          context: { clientId: 'client-1' },
        },
      ]);
    });

    it('returns 501 when the bridge does not support generation', async () => {
      const bridge = fakeBridge();
      delete bridge.generateSessionContent;
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session/session-A/generate')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: 'Translate hello' });

      expect(res.status).toBe(501);
      expect(res.body.code).toBe('generation_not_supported');
    });

    it('streams an error event when generation fails', async () => {
      const bridge = fakeBridge({
        async *generateSessionContentImpl() {
          yield {
            type: 'started',
            requestId: 'failed-request',
            model: 'fast-model',
            modelSource: 'fast',
          };
          throw new Error('upstream failed');
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session/session-A/generate')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: 'Translate hello' });

      expect(res.status).toBe(200);
      expect(res.text).toContain('event: started');
      expect(res.text).toContain('event: error');
      expect(res.text).toContain('"type":"error"');
      expect(res.text).toContain('"code":"generation_failed"');
    });

    it.each([
      { prompt: '' },
      { prompt: 42 },
      { prompt: 'x'.repeat(32 * 1024 + 1) },
    ])('rejects invalid prompts before opening SSE', async (body) => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session/session-A/generate')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send(body);

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_prompt');
      expect(bridge.generateSessionContentCalls).toHaveLength(0);
    });

    it('does not block closing the session while generation is streaming', async () => {
      let markStarted: (() => void) | undefined;
      let finishGeneration: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const finish = new Promise<void>((resolve) => {
        finishGeneration = resolve;
      });
      const bridge = fakeBridge({
        async *generateSessionContentImpl() {
          markStarted?.();
          yield {
            type: 'started',
            requestId: 'streaming-request',
            model: 'fast-model',
            modelSource: 'fast',
          };
          await finish;
          yield {
            type: 'done',
            requestId: 'streaming-request',
            model: 'fast-model',
            modelSource: 'fast',
          };
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const generation = request(app)
        .post('/session/session-A/generate')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: 'Translate hello' })
        .then((res) => res);

      await started;
      const close = await request(app)
        .delete('/session/session-A')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send();
      finishGeneration?.();
      await generation;

      expect(close.status).toBe(204);
      expect(bridge.closeCalls).toHaveLength(1);
    });
  });

  describe('streaming BTW routes', () => {
    function streamingBridge() {
      const bridge = fakeBridge();
      bridge.generateSessionBtwStream = vi.fn(async function* () {
        yield {
          type: 'delta' as const,
          requestId: 'upstream',
          seq: 0,
          text: 'partial',
        };
        yield {
          type: 'done' as const,
          requestId: 'upstream',
          model: 'main',
          modelSource: 'main' as const,
        };
      });
      return bridge;
    }

    it('streams answers before completion, resumes pending work, and releases close admission', async () => {
      let finish!: () => void;
      const completion = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let completed = false;
      const bridge = streamingBridge();
      bridge.generateSessionBtwStream = vi.fn(async function* () {
        yield {
          type: 'delta' as const,
          requestId: 'upstream',
          seq: 0,
          text: 'partial',
        };
        await completion;
        completed = true;
        yield {
          type: 'done' as const,
          requestId: 'upstream',
          model: 'main',
          modelSource: 'main' as const,
        };
      });
      let port = baseOpts.port;
      const app = createServeApp(
        { ...baseOpts, token: 'btw-test-token' },
        () => port,
        { bridge },
      );
      const server = createServer(app);
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      port = (server.address() as AddressInfo).port;
      const url = `http://127.0.0.1:${port}/session/session-A/btw/stream`;
      const controller = new AbortController();
      const submit = (resume: boolean) =>
        fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Host: `127.0.0.1:${port}`,
            Authorization: 'Bearer btw-test-token',
            'X-Qwen-Client-Id': 'client-1',
          },
          body: JSON.stringify({
            question: ' Why? ',
            requestId: 'request-1',
            resume,
          }),
          signal: controller.signal,
        });
      const readThrough = async (
        reader: ReadableStreamDefaultReader<Uint8Array>,
        marker: string,
        text = '',
      ) => {
        const decoder = new TextDecoder();
        while (!text.includes(marker)) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error(`SSE ended before ${marker}`);
          text += decoder.decode(chunk.value, { stream: true });
        }
        return text;
      };
      try {
        const response = await submit(false);
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain(
          'text/event-stream',
        );
        const reader = response.body!.getReader();
        const partial = await readThrough(reader, '"answer":"partial"');
        expect(partial).toContain('event: answer');
        expect(partial).not.toContain('event: done');
        expect(completed).toBe(false);
        const resumed = await submit(true);
        const resumedReader = resumed.body!.getReader();
        const resumedPartial = await readThrough(
          resumedReader,
          '"answer":"partial"',
        );
        expect(resumedPartial).toContain('event: answer');
        expect(resumedPartial).not.toContain('event: done');
        expect(completed).toBe(false);
        expect(bridge.generateSessionBtwStream).toHaveBeenCalledExactlyOnceWith(
          'session-A',
          'Why?',
          expect.any(AbortSignal),
          { clientId: 'client-1' },
        );
        const close = await request(app)
          .delete('/session/session-A')
          .set('Host', `127.0.0.1:${port}`)
          .set('Authorization', 'Bearer btw-test-token');
        expect(close.status).toBe(204);
        expect(bridge.closeCalls).toHaveLength(1);
        expect(completed).toBe(false);
        finish();
        for (const [bodyReader, prefix] of [
          [reader, partial],
          [resumedReader, resumedPartial],
        ] as const) {
          const text = await readThrough(bodyReader, 'event: done\n', prefix);
          expect(text.indexOf('event: answer')).toBeLessThan(
            text.indexOf('event: done'),
          );
        }
        const cached = await request(app)
          .post('/session/session-A/btw/stream')
          .set('Host', `127.0.0.1:${port}`)
          .set('Authorization', 'Bearer btw-test-token')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ question: 'Why?', requestId: 'request-1', resume: true });
        expect(cached.text).toContain('event: done');
        expect(bridge.generateSessionBtwStream).toHaveBeenCalledTimes(1);
        const conflict = await request(app)
          .post('/session/session-A/btw/stream')
          .set('Host', `127.0.0.1:${port}`)
          .set('Authorization', 'Bearer btw-test-token')
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ question: 'Different?', requestId: 'request-1' });
        expect(conflict.status).toBe(409);
        expect(conflict.body.code).toBe('btw_request_conflict');
        expect(bridge.generateSessionBtwCalls).toEqual([]);
      } finally {
        finish();
        controller.abort();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it.each([
      { question: '', requestId: 'valid' },
      { question: 'x'.repeat(BTW_MAX_INPUT_LENGTH + 1), requestId: 'valid' },
      { question: 'Why?', requestId: '../invalid' },
      { question: 'Why?', requestId: 'valid', resume: 'yes' },
    ])('rejects invalid streaming BTW input before dispatch', async (body) => {
      const bridge = streamingBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const response = await request(app)
        .post('/session/session-A/btw/stream')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send(body);
      expect(response.status).toBe(400);
      expect(bridge.generateSessionBtwStream).not.toHaveBeenCalled();
    });

    it('returns 410 for an unknown resume, and 501 for unsupported streaming', async () => {
      const bridge = streamingBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const response = await request(app)
        .post('/session/session-A/btw/stream')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ question: 'Why?', requestId: 'unknown', resume: true });
      expect(response.status).toBe(410);
      expect(response.body.code).toBe('btw_expired');
      expect(bridge.generateSessionBtwStream).not.toHaveBeenCalled();
      delete bridge.generateSessionBtwStream;
      const unsupported = await request(app)
        .post('/session/session-A/btw/stream')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ question: 'Why?', requestId: 'unknown' });
      expect(unsupported.status).toBe(501);
      expect(unsupported.body.code).toBe('btw_stream_not_supported');
    });

    it('counts the BTW stream in the shared occupancy and refuses at the cap', async () => {
      let finish!: () => void;
      const park = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const bridge = streamingBridge();
      bridge.generateSessionBtwStream = vi.fn(async function* () {
        yield {
          type: 'delta' as const,
          requestId: 'upstream',
          seq: 0,
          text: 'partial',
        };
        await park;
        yield {
          type: 'done' as const,
          requestId: 'upstream',
          model: 'main',
          modelSource: 'main' as const,
        };
      });
      let port = baseOpts.port;
      const app = createServeApp(
        {
          ...baseOpts,
          token: 'btw-cap-token',
          maxConnections: 10,
          maxSseConnections: 1,
        },
        () => port,
        { bridge },
      );
      const server = createServer(app);
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      port = (server.address() as AddressInfo).port;
      const before = getSseOccupancy();
      const controller = new AbortController();
      const submit = (requestId: string, question = 'Why?', resume = false) =>
        fetch(`http://127.0.0.1:${port}/session/session-A/btw/stream`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Host: `127.0.0.1:${port}`,
            Authorization: 'Bearer btw-cap-token',
            'X-Qwen-Client-Id': 'client-1',
          },
          body: JSON.stringify({ question, requestId, resume }),
          signal: controller.signal,
        });
      try {
        const first = await submit('request-cap');
        expect(first.status).toBe(200);
        expect(first.headers.get('content-type')).toContain(
          'text/event-stream',
        );
        await vi.waitFor(
          () => {
            expect(getSseOccupancy().bySurface.artifactLibrary).toBe(
              before.bySurface.artifactLibrary + 1,
            );
          },
          { timeout: 5_000 },
        );

        // The parked stream holds the only admission slot; a second BTW
        // stream must get the shared explicit refusal, not a silent stall.
        const second = await submit('request-cap-2');
        expect(second.status).toBe(503);
        expect(second.headers.get('retry-after')).toBe('5');
        expect(await second.json()).toEqual({
          error:
            'Daemon SSE connection limit reached (1/1). ' +
            'Retry after the Retry-After interval.',
          code: 'sse_connection_limit_exceeded',
          limit: 1,
          active: 1,
          scope: 'daemon',
        });

        // Terminal outcomes survive saturation (review R1-5): a duplicate
        // requestId with a different question is a permanent 409, and an
        // unknown resume a permanent 410 — neither may degrade into the
        // retryable 503 that would loop the client forever.
        const conflict = await submit('request-cap', 'Different?');
        expect(conflict.status).toBe(409);
        expect(((await conflict.json()) as { code: string }).code).toBe(
          'btw_request_conflict',
        );
        const expired = await submit('request-unknown', 'Why?', true);
        expect(expired.status).toBe(410);
        expect(((await expired.json()) as { code: string }).code).toBe(
          'btw_expired',
        );
        // Cheap-refusal invariant: none of the refused attempts started the
        // bridge side request (which holds generation alive independently
        // of HTTP) — only the first, admitted stream did.
        expect(bridge.generateSessionBtwStream).toHaveBeenCalledTimes(1);
      } finally {
        finish();
        controller.abort();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      await vi.waitFor(
        () => {
          expect(getSseOccupancy().total).toBe(before.total);
        },
        { timeout: 5_000 },
      );
    });

    it('rejects invalid streaming cancellation IDs without requiring a question', async () => {
      const bridge = streamingBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const response = await request(app)
        .delete('/session/session-A/btw/stream/bad%20id')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        code: 'invalid_btw_request',
        error: 'A valid requestId is required',
      });
      expect(bridge.generateSessionBtwStream).not.toHaveBeenCalled();
    });

    it('remembers cancellation that arrives before the initial POST', async () => {
      const bridge = streamingBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const cancelled = await request(app)
        .delete('/session/session-A/btw/stream/cancel-first')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(cancelled.status).toBe(204);
      const result = await request(app)
        .post('/session/session-A/btw/stream')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ question: 'Why?', requestId: 'cancel-first' });
      expect(result.text).toContain('btw_cancelled');
      expect(bridge.generateSessionBtwStream).not.toHaveBeenCalled();
    });

    it('cancels a cached request after its client detached, but rejects unknown cancels', async () => {
      let attached = true;
      let signal: AbortSignal | undefined;
      let started: (() => void) | undefined;
      const admitted = new Promise<void>((resolve) => {
        started = resolve;
      });
      const bridge = fakeBridge({
        getPendingPromptsImpl: () => {
          if (!attached)
            throw new InvalidClientIdError('session-A', 'client-1');
          return [];
        },
      });
      bridge.generateSessionBtwStream = async function* (
        _session,
        _question,
        generationSignal,
      ) {
        signal = generationSignal;
        started?.();
        await new Promise<void>((resolve) =>
          generationSignal.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
        yield {
          type: 'done',
          requestId: 'upstream',
          model: 'main',
          modelSource: 'main',
        };
      };
      const app = createServeApp(baseOpts, undefined, { bridge });
      const generation = request(app)
        .post('/session/session-A/btw/stream')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ question: 'Why?', requestId: 'known' })
        .then((response) => response);
      await admitted;
      attached = false;
      const cancel = (id: string) =>
        request(app)
          .delete(`/session/session-A/btw/stream/${id}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('X-Qwen-Client-Id', 'client-1');
      expect((await cancel('known')).status).toBe(204);
      expect(signal?.aborted).toBe(true);
      expect((await generation).text).toContain('btw_cancelled');
      const unknown = await cancel('unknown');
      expect(unknown.status).toBe(400);
      expect(unknown.body.code).toBe('invalid_client_id');
    });

    it('returns 429 when all 32 requests are active and still cancels a known request', async () => {
      const signals = new Map<string, AbortSignal>();
      const finishers: Array<() => void> = [];
      let ready!: () => void;
      const admitted = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const bridge = fakeBridge();
      bridge.generateSessionBtwStream = vi.fn(
        async function* (_session, question, signal) {
          signals.set(question, signal);
          if (signals.size === 32) ready();
          await new Promise<void>((resolve) => {
            finishers.push(resolve);
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          yield {
            type: 'done' as const,
            requestId: 'upstream',
            model: 'main',
            modelSource: 'main' as const,
          };
        },
      );
      const app = createServeApp(baseOpts, undefined, { bridge });
      const submit = (id: string) =>
        request(app)
          .post('/session/session-A/btw/stream')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ question: id, requestId: id });
      const generations = Array.from({ length: 32 }, (_, i) =>
        submit(`active-${i}`).then((response) => response),
      );
      try {
        await admitted;
        const rejected = await submit('overflow');
        expect(rejected.status).toBe(429);
        expect(rejected.body.code).toBe('btw_limit');
        const cancel = await request(app)
          .delete('/session/session-A/btw/stream/active-0')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(cancel.status).toBe(204);
        expect(signals.get('active-0')?.aborted).toBe(true);
        expect(
          [...signals]
            .filter(([id]) => id !== 'active-0')
            .every(([, signal]) => !signal.aborted),
        ).toBe(true);
      } finally {
        for (const finish of finishers) finish();
        await Promise.all(generations);
      }
    });

    it('rejects malformed client IDs for starts and cancellations', async () => {
      const bridge = streamingBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      for (const response of await Promise.all([
        request(app)
          .post('/session/session-A/btw/stream')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('X-Qwen-Client-Id', 'bad client')
          .send({ question: 'Why?', requestId: 'request' }),
        request(app)
          .delete('/session/session-A/btw/stream/request')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('X-Qwen-Client-Id', 'bad client'),
      ]))
        expect(response.status).toBe(400);
      expect(bridge.generateSessionBtwStream).not.toHaveBeenCalled();
    });
  });

  describe('POST /session/:id/btw', () => {
    it('trims the question and forwards client identity plus an abort signal', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session/session-A/btw')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ question: '  what now?  ' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        sessionId: 'session-A',
        answer: 'mock btw answer',
      });
      expect(bridge.generateSessionBtwCalls).toEqual([
        expect.objectContaining({
          sessionId: 'session-A',
          question: 'what now?',
          signal: expect.any(AbortSignal),
          context: { clientId: 'client-1' },
        }),
      ]);
      expect(bridge.generateSessionBtwCalls[0]?.signal?.aborted).toBe(false);
    });

    it('rejects empty and oversized questions before bridge dispatch', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });

      const empty = await request(app)
        .post('/session/session-A/btw')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ question: '   ' });
      const oversized = await request(app)
        .post('/session/session-A/btw')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ question: 'x'.repeat(BTW_MAX_INPUT_LENGTH + 1) });

      expect(empty.status).toBe(400);
      expect(oversized.status).toBe(400);
      expect(bridge.generateSessionBtwCalls).toEqual([]);
    });

    it('rejects a malformed client id before bridge dispatch', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session/session-A/btw')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'bad client id')
        .send({ question: 'what now?' });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_client_id');
      expect(bridge.generateSessionBtwCalls).toEqual([]);
    });

    it('maps bridge errors through the standard route error response', async () => {
      const bridge = fakeBridge({
        generateSessionBtwImpl: async () => {
          throw new Error('btw failed');
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session/session-A/btw')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ question: 'what now?' });

      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'btw failed' });
      expect(bridge.generateSessionBtwCalls).toHaveLength(1);
    });
  });

  describe('POST /session/:id/shell', () => {
    const tokenOpts: ServeOptions = {
      ...baseOpts,
      token: 'secret',
      enableSessionShell: true,
    };
    const auth = (req: request.Test): request.Test =>
      req
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');

    it('executes on trusted loopback without a token when explicitly enabled', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, enableSessionShell: true },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session/session-A/shell')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ command: 'pwd' });
      expect(res.status).toBe(200);
      expect(bridge.shellCalls).toHaveLength(1);
      expect(bridge.shellCalls[0]).toMatchObject({
        sessionId: 'session-A',
        command: 'pwd',
        context: { clientId: 'client-1' },
      });
    });

    it('denies shell execution in a non-trusted tokenless embed', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...nonTrustedEmbedOpts, enableSessionShell: true },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session/session-A/shell')
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ command: 'pwd' });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('token_required');
      expect(bridge.shellCalls).toHaveLength(0);
    });

    it('keeps trusted-loopback shell disabled without the explicit flag', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/shell')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ command: 'pwd' });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('session_shell_disabled');
      expect(bridge.shellCalls).toHaveLength(0);
    });

    it('403 session_shell_disabled when token auth is present but flag is off', async () => {
      const bridge = fakeBridge();
      const app = createServeApp({ ...baseOpts, token: 'secret' }, undefined, {
        bridge,
      });
      const res = await request(app)
        .post('/session/session-A/shell')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({ command: 'pwd' });
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({
        code: 'session_shell_disabled',
        errorKind: 'session_shell_disabled',
      });
      expect(bridge.shellCalls).toHaveLength(0);
    });

    it('403 client_id_required before command validation when enabled without X-Qwen-Client-Id', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).post('/session/session-A/shell'),
      ).send({ command: '' });
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({
        code: 'client_id_required',
        errorKind: 'client_id_required',
      });
      expect(bridge.shellCalls).toHaveLength(0);
    });

    it('400 invalid_client_id for malformed X-Qwen-Client-Id before bridge dispatch', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).post('/session/session-A/shell'))
        .set('X-Qwen-Client-Id', 'bad client id')
        .send({ command: 'pwd' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_client_id');
      expect(bridge.shellCalls).toHaveLength(0);
    });

    it('400 for empty command after a valid client id is present', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).post('/session/session-A/shell'))
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ command: '   ' });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('`command` is required');
      expect(bridge.shellCalls).toHaveLength(0);
    });

    it('calls the bridge with a session-bound client context on success', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).post('/session/session-A/shell'))
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ command: 'pwd' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        exitCode: 0,
        output: '$ pwd',
        aborted: false,
        timedOut: false,
      });
      expect(bridge.shellCalls).toEqual([
        {
          sessionId: 'session-A',
          command: 'pwd',
          signal: expect.any(AbortSignal),
          context: { clientId: 'client-1' },
        },
      ]);
    });

    it('forwards a validated executionId to the bridge context', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).post('/session/session-A/shell'))
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ command: 'pwd', executionId: 'shell-exec-1' });
      expect(res.status).toBe(200);
      expect(bridge.shellCalls[0]?.context).toEqual({
        clientId: 'client-1',
        shellExecutionId: 'shell-exec-1',
      });
    });
    it('rejects malformed executionId before bridge dispatch', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).post('/session/session-A/shell'))
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ command: 'pwd', executionId: 'bad id' });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('`executionId`');
      expect(bridge.shellCalls).toHaveLength(0);
    });

    it('maps bridge InvalidClientIdError to the existing invalid_client_id response', async () => {
      const bridge = fakeBridge({
        shellImpl: async () => {
          throw new InvalidClientIdError('session-A', 'client-2');
        },
      });
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(request(app).post('/session/session-A/shell'))
        .set('X-Qwen-Client-Id', 'client-2')
        .send({ command: 'pwd' });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_client_id',
        sessionId: 'session-A',
        clientId: 'client-2',
      });
    });

    it('treats an empty token string as trusted-loopback no-token mode', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, token: '', enableSessionShell: true },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session/session-A/shell')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ command: 'pwd' });
      expect(res.status).toBe(200);
      expect(bridge.shellCalls).toHaveLength(1);
    });

    it('maps bridge shell policy errors to stable REST error kinds', async () => {
      const disabledBridge = fakeBridge({
        shellImpl: async () => {
          throw new SessionShellDisabledError();
        },
      });
      const disabledApp = createServeApp(tokenOpts, undefined, {
        bridge: disabledBridge,
      });
      const disabled = await auth(
        request(disabledApp).post('/session/session-A/shell'),
      )
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ command: 'pwd' });
      expect(disabled.status).toBe(403);
      expect(disabled.body.errorKind).toBe('session_shell_disabled');

      const clientRequiredBridge = fakeBridge({
        shellImpl: async () => {
          throw new SessionShellClientRequiredError();
        },
      });
      const clientRequiredApp = createServeApp(tokenOpts, undefined, {
        bridge: clientRequiredBridge,
      });
      const clientRequired = await auth(
        request(clientRequiredApp).post('/session/session-A/shell'),
      )
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ command: 'pwd' });
      expect(clientRequired.status).toBe(403);
      expect(clientRequired.body.errorKind).toBe('client_id_required');
    });
  });

  describe('POST /session/:id/approval-mode (#4175 Wave 4 PR 17)', () => {
    // Non-strict route: works on no-token loopback defaults (matches
    // POST /session/:id/model). Token-configured tests still forward
    // `Authorization: Bearer …`.
    const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
    const auth = (req: request.Test): request.Test =>
      req
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');

    it('200 on no-token daemon without bearer auth', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/approval-mode')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ mode: 'yolo' });
      expect(res.status).toBe(200);
      expect(bridge.setApprovalModeCalls).toHaveLength(1);
    });

    it('200 with the typed result on success and persist defaults to false', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).post('/session/session-A/approval-mode'),
      ).send({ mode: 'yolo' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        sessionId: 'session-A',
        mode: 'yolo',
        previous: 'default',
        persisted: false,
      });
      expect(bridge.setApprovalModeCalls).toHaveLength(1);
      expect(bridge.setApprovalModeCalls[0]).toMatchObject({
        sessionId: 'session-A',
        mode: 'yolo',
        opts: { persist: false },
      });
    });

    it.each([true, false])(
      'forwards DAC planMode=%s with its execution policy',
      async (planMode) => {
        const bridge = fakeBridge();
        const app = createServeApp(tokenOpts, undefined, { bridge });
        const res = await auth(
          request(app).post('/session/session-A/approval-mode'),
        ).send({ mode: 'yolo', planMode });

        expect(res.status).toBe(200);
        expect(bridge.setApprovalModeCalls).toEqual([
          expect.objectContaining({
            sessionId: 'session-A',
            mode: 'yolo',
            opts: { persist: false, planMode },
          }),
        ]);
      },
    );

    it.each([
      { mode: 'plan', planMode: true },
      { mode: 'plan', planMode: false },
      { mode: 'yolo', planMode: 'true' },
      { mode: 'default', planMode: null },
    ])(
      'rejects invalid DAC planning control %j before the bridge',
      async (body) => {
        const bridge = fakeBridge();
        const app = createServeApp(tokenOpts, undefined, { bridge });
        const res = await auth(
          request(app).post('/session/session-A/approval-mode'),
        ).send(body);

        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_plan_mode');
        expect(bridge.setApprovalModeCalls).toEqual([]);
      },
    );

    it('forwards persist:true to the bridge', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).post('/session/session-A/approval-mode'),
      ).send({ mode: 'auto-edit', persist: true });
      expect(res.status).toBe(200);
      expect(res.body.persisted).toBe(true);
      expect(bridge.setApprovalModeCalls[0]?.opts).toEqual({ persist: true });
    });

    it('passes client identity context into the bridge', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).post('/session/session-A/approval-mode'),
      )
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ mode: 'plan' });
      expect(res.status).toBe(200);
      expect(bridge.setApprovalModeCalls[0]?.context).toEqual({
        clientId: 'client-1',
      });
    });

    it('400 on missing or unknown mode literal', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const missing = await auth(
        request(app).post('/session/session-A/approval-mode'),
      ).send({});
      expect(missing.status).toBe(400);
      expect(missing.body.code).toBe('invalid_approval_mode');
      expect(missing.body.allowed).toEqual([
        'plan',
        'default',
        'auto-edit',
        'auto',
        'yolo',
      ]);
      const unknown = await auth(
        request(app).post('/session/session-A/approval-mode'),
      ).send({ mode: 'super-yolo' });
      expect(unknown.status).toBe(400);
      expect(bridge.setApprovalModeCalls).toHaveLength(0);
    });

    it('400 when persist is non-boolean', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).post('/session/session-A/approval-mode'),
      ).send({ mode: 'yolo', persist: 'truthy' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_persist_flag');
      expect(bridge.setApprovalModeCalls).toHaveLength(0);
    });

    it('403 with errorKind=auth_env_error when bridge throws TrustGateError', async () => {
      const bridge = fakeBridge({
        setApprovalModeImpl: async () => {
          throw new TrustGateError(
            'Cannot enable privileged approval modes in an untrusted folder.',
          );
        },
      });
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).post('/session/session-A/approval-mode'),
      ).send({ mode: 'yolo' });
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({
        code: 'trust_gate',
        errorKind: 'auth_env_error',
      });
    });

    it('404 when bridge reports unknown session', async () => {
      const bridge = fakeBridge({
        setApprovalModeImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).post('/session/missing/approval-mode'),
      ).send({ mode: 'yolo' });
      expect(res.status).toBe(404);
      expect(res.body.sessionId).toBe('missing');
    });
  });
});
