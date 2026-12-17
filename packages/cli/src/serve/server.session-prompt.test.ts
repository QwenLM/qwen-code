/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeDaemonLog,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  bindSessionPrsFromPromptCommandMock,
  baseOpts,
  WS_BOUND,
  WS_DIFFERENT,
} from './__tests__/server-test-fixture.js';
import { realpathSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import { trace, type Span } from '@opentelemetry/api';
import { ChannelDeliveryAuthorizationStore } from './channel-delivery-authorization.js';
import {
  CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY,
  CHANNEL_BOUND_RELAY_META_KEY,
  registerChannelWorkerPromptAuthorization,
  revokeChannelWorkerPromptAuthorization,
} from './channel-worker-prompt-authorization.js';
import {
  CHANNEL_PROMPT_DISPLAY_TEXT_META_KEY,
  CHANNEL_PROMPT_META_KEY,
} from '@qwen-code/channel-base';
import { RequestError } from '@agentclientprotocol/sdk';
import {
  InvalidClientIdError,
  PromptQueueFullError,
  BridgeChannelQuarantinedError,
  SessionNotFoundError,
} from './acp-session-bridge.js';
import { createWorkspaceRegistry } from './workspace-registry.js';

describe('createServeApp', () => {
  describe('POST /session/:id/prompt', () => {
    it('202 with promptId on success; route :id wins over body sessionId', async () => {
      const bridge = fakeBridge({
        promptImpl: async () => ({ stopReason: 'end_turn' }),
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          sessionId: 'spoofed-session-B',
          prompt: [{ type: 'text', text: 'hi' }],
        });
      expect(res.status).toBe(202);
      expect(res.body.promptId).toBeDefined();
      expect(typeof res.body.promptId).toBe('string');
      expect(typeof res.body.lastEventId).toBe('number');
      // Allow the async bridge call to settle.
      await new Promise((r) => setTimeout(r, 20));
      expect(bridge.promptCalls).toHaveLength(1);
      expect(bridge.promptCalls[0]?.sessionId).toBe('session-A');
      expect(bridge.promptCalls[0]?.req.sessionId).toBe('session-A');
    });

    it('hands the first text block of an admitted /review prompt to the binder', async () => {
      bindSessionPrsFromPromptCommandMock.mockClear();
      const bridge = fakeBridge({
        promptImpl: async () => ({ stopReason: 'end_turn' }),
      });
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        primaryWorkspaceTrusted: true,
      });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: '/review 42 --comment' }] });
      expect(res.status).toBe(202);
      // Allow the fire-and-forget bind hand-off to run.
      await new Promise((r) => setTimeout(r, 20));
      expect(bindSessionPrsFromPromptCommandMock).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceCwd: expect.any(String) }),
        'session-A',
        '/review 42 --comment',
        expect.objectContaining({
          archiveCoordinator: expect.anything(),
        }),
      );
    });

    it('warns when a live bind was declined by the repository qualifier', async () => {
      // A policy decline leaves no visible side effect on the session, so the
      // hook's warning is the only place an operator can see it happen.
      bindSessionPrsFromPromptCommandMock.mockClear();
      bindSessionPrsFromPromptCommandMock.mockResolvedValueOnce({
        workspaceCwd: '/workspace',
        scanned: 1,
        bound: 0,
        written: 0,
        alreadyBound: 0,
        overLimit: 0,
        unresolved: 0,
        repoDeclined: 1,
      });
      const daemonLog = fakeDaemonLog();
      const bridge = fakeBridge({
        promptImpl: async () => ({ stopReason: 'end_turn' }),
      });
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        primaryWorkspaceTrusted: true,
        daemonLog,
      });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: '/verify-pr 42 --repo other/x' }],
        });
      expect(res.status).toBe(202);
      await new Promise((r) => setTimeout(r, 20));
      expect(daemonLog.warn).toHaveBeenCalledWith(
        'session PR bind incomplete',
        expect.objectContaining({ repoDeclined: 1 }),
      );
    });

    it('does not hand a /review line from a later text block to the binder', async () => {
      // @-imported file content and other later blocks can quote `/review N`
      // without requesting one; only the first text block is the user prompt.
      bindSessionPrsFromPromptCommandMock.mockClear();
      const bridge = fakeBridge({
        promptImpl: async () => ({ stopReason: 'end_turn' }),
      });
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        primaryWorkspaceTrusted: true,
      });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [
            { type: 'text', text: 'please look' },
            { type: 'text', text: '/review 42' },
          ],
        });
      expect(res.status).toBe(202);
      await new Promise((r) => setTimeout(r, 20));
      expect(bindSessionPrsFromPromptCommandMock).toHaveBeenCalledWith(
        expect.anything(),
        'session-A',
        'please look',
        expect.anything(),
      );
      expect(bindSessionPrsFromPromptCommandMock).not.toHaveBeenCalledWith(
        expect.anything(),
        'session-A',
        expect.stringContaining('/review'),
        expect.anything(),
      );
    });

    it('does not hand a /review prompt to the binder in an untrusted workspace', async () => {
      // Direct app tests default to an untrusted primary workspace; the
      // route's own gate must keep the bind out even before the helper runs.
      bindSessionPrsFromPromptCommandMock.mockClear();
      const bridge = fakeBridge({
        promptImpl: async () => ({ stopReason: 'end_turn' }),
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: '/review 42' }] });
      expect(res.status).toBe(202);
      await new Promise((r) => setTimeout(r, 20));
      expect(bindSessionPrsFromPromptCommandMock).not.toHaveBeenCalled();
    });

    it('keeps the 202 response when the binder rejects', async () => {
      bindSessionPrsFromPromptCommandMock.mockClear();
      bindSessionPrsFromPromptCommandMock.mockRejectedValueOnce(
        new Error('draining'),
      );
      const bridge = fakeBridge({
        promptImpl: async () => ({ stopReason: 'end_turn' }),
      });
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        primaryWorkspaceTrusted: true,
      });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: '/review 42' }] });
      expect(res.status).toBe(202);
      await new Promise((r) => setTimeout(r, 20));
      expect(bridge.promptCalls).toHaveLength(1);
    });

    it('keeps the 202 response when the binder never settles', async () => {
      bindSessionPrsFromPromptCommandMock.mockClear();
      bindSessionPrsFromPromptCommandMock.mockImplementationOnce(
        () => new Promise(() => {}),
      );
      const bridge = fakeBridge({
        promptImpl: async () => ({ stopReason: 'end_turn' }),
      });
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        primaryWorkspaceTrusted: true,
      });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: '/review 42' }] });
      expect(res.status).toBe(202);
      await new Promise((r) => setTimeout(r, 20));
      expect(bridge.promptCalls).toHaveLength(1);
    });

    it('does not bind a channel-relayed /review prompt', async () => {
      bindSessionPrsFromPromptCommandMock.mockClear();
      const bridge = fakeBridge({
        promptImpl: async () => ({ stopReason: 'end_turn' }),
      });
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        primaryWorkspaceTrusted: true,
      });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: '/review 42' }],
          _meta: { [CHANNEL_PROMPT_META_KEY]: true },
        });
      expect(res.status).toBe(202);
      await new Promise((r) => setTimeout(r, 20));
      expect(bindSessionPrsFromPromptCommandMock).not.toHaveBeenCalled();
    });

    it('400 when the prompt carries more than 256 media blocks', async () => {
      // Same amplification guard as the mid-turn route: repeated media
      // references resolve into per-occurrence inline bytes at dispatch.
      const bridge = fakeBridge({
        promptImpl: async () => ({ stopReason: 'end_turn' }),
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [
            { type: 'text', text: 'hi' },
            ...Array.from({ length: 257 }, () => ({
              type: 'image',
              data: 'aW1n',
              mimeType: 'image/png',
            })),
          ],
        });
      expect(res.status).toBe(400);
      expect(bridge.promptCalls).toHaveLength(0);
    });

    it('400 when a non-text prompt block is malformed (validated before admission)', async () => {
      // Without per-block validation the block is admitted and only fails
      // the ACP child's schema parse later, surfacing an async turn error
      // instead of a synchronous 400.
      const bridge = fakeBridge({
        promptImpl: async () => ({ stopReason: 'end_turn' }),
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [
            { type: 'text', text: 'hi' },
            { type: 'image', data: 'aW1n' },
          ],
        });
      expect(res.status).toBe(400);
      expect(bridge.promptCalls).toHaveLength(0);
    });

    it.each([
      ['exact', 'image/svg+xml'],
      ['parameter suffix', 'image/svg+xml;charset=utf-8'],
      ['uppercase', 'image/SVG+XML'],
    ])(
      '400 when a prompt media block is SVG: %s (raster-only policy)',
      async (_label, mimeType) => {
        // Same normalizing gate as the mid-turn route and the upload route.
        const bridge = fakeBridge({
          promptImpl: async () => ({ stopReason: 'end_turn' }),
        });
        const app = createServeApp(baseOpts, undefined, { bridge });
        const res = await request(app)
          .post('/session/session-A/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [
              { type: 'text', text: 'hi' },
              { type: 'image', data: 'PHN2Zz4=', mimeType },
            ],
          });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('SVG images are not supported');
        expect(bridge.promptCalls).toHaveLength(0);
      },
    );

    it('202 still admits legacy inline audio blocks (child-side validation)', async () => {
      // The per-block validation is scoped to image blocks; legacy audio
      // prompts keep their pre-existing behavior (the ACP child validates).
      const bridge = fakeBridge({
        promptImpl: async () => ({ stopReason: 'end_turn' }),
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [
            { type: 'text', text: 'hi' },
            { type: 'audio', data: 'YXVk', mimeType: 'audio/wav' },
          ],
        });
      expect(res.status).toBe(202);
      await new Promise((r) => setTimeout(r, 20));
      expect(bridge.promptCalls).toHaveLength(1);
    });

    it('202 accepts valid inline and reference attachment blocks', async () => {
      const bridge = fakeBridge({
        promptImpl: async () => ({ stopReason: 'end_turn' }),
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [
            { type: 'text', text: 'hi' },
            { type: 'image', data: 'aW1n', mimeType: 'image/png' },
            {
              type: 'image',
              attachmentId: 'media-1',
              mimeType: 'image/png',
              size: 4,
            },
            {
              type: 'resource',
              attachmentId: 'notes.txt',
              mimeType: 'text/plain',
              size: 0,
            },
          ],
        });
      expect(res.status).toBe(202);
      await new Promise((r) => setTimeout(r, 20));
      expect(bridge.promptCalls).toHaveLength(1);
      expect(bridge.promptCalls[0]?.req.prompt).toEqual([
        { type: 'text', text: 'hi' },
        { type: 'image', data: 'aW1n', mimeType: 'image/png' },
        {
          type: 'image',
          attachmentId: 'media-1',
          mimeType: 'image/png',
          size: 4,
        },
        {
          type: 'resource',
          attachmentId: 'notes.txt',
          mimeType: 'text/plain',
          size: 0,
        },
      ]);
    });

    it('202 envelope carries eventEpoch alongside lastEventId (DAEMON-001)', async () => {
      // A client seeding its SSE resume cursor from this 202 must also
      // learn the bus epoch, or a daemon restart between the 202 and the
      // subscription would go undetected.
      const bridge = fakeBridge({
        getSessionLastEventIdImpl: () => 7,
        getSessionEventEpochImpl: () => 'epoch-abc',
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: 'hi' }] });
      expect(res.status).toBe(202);
      expect(res.body.lastEventId).toBe(7);
      expect(res.body.eventEpoch).toBe('epoch-abc');
    });

    it('deduplicates a repeated idempotency key into the original admission (W4)', async () => {
      // A channel relay marks acceptance durably AFTER the 202; a crash or
      // write failure in that gap (or a lost response) makes it retry with
      // the same key. The retry must return the original admission without
      // enqueueing a second turn.
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const first = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: 'event' }],
          idempotencyKey: 'task-42',
          _meta: { 'qwen.daemon.followupSuggestionCount': 2 },
        });
      expect(first.status).toBe(202);

      const retry = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: 'event' }],
          idempotencyKey: 'task-42',
          _meta: { 'qwen.daemon.followupSuggestionCount': 0 },
        });
      expect(retry.status).toBe(202);
      expect(retry.body.promptId).toBe(first.body.promptId);
      expect(retry.body.deduplicated).toBe(true);
      expect(bridge.promptCalls).toHaveLength(1);

      // A different event admits normally.
      const other = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: 'another event' }],
          idempotencyKey: 'task-43',
          _meta: { 'qwen.daemon.followupSuggestionCount': 0 },
        });
      expect(other.status).toBe(202);
      expect(other.body.promptId).not.toBe(first.body.promptId);
      expect(other.body.deduplicated).toBeUndefined();
      expect(bridge.promptCalls).toHaveLength(2);
      // The key is route-level admission metadata, never prompt content.
      expect(bridge.promptCalls[0]?.req).not.toHaveProperty('idempotencyKey');
      expect(bridge.promptCalls[0]?.req._meta).toMatchObject({
        'qwen.daemon.followupSuggestionCount': 2,
      });
      expect(bridge.promptCalls[1]?.req._meta).toMatchObject({
        'qwen.daemon.followupSuggestionCount': 0,
      });
    });

    it('requires proof from the admission runtime before accepting the skill effects check', async () => {
      const bridge = fakeBridge();
      bridge.updateTurnSkillLease = vi.fn(async () => ({
        digest: 'd'.repeat(64),
      }));
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        primaryWorkspaceTrusted: true,
      });
      const submit = (pinSkills: boolean) =>
        request(app)
          .post('/session/session-A/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [{ type: 'text', text: 'guarded' }],
            pinSkills,
            requireSessionSkillEffects: true,
          });
      expect((await submit(false)).status).toBe(400);
      const declined = await submit(true);
      expect(declined.status).toBe(409);
      expect(declined.body).toMatchObject({
        code: 'turn_skill_session_effects_unavailable',
        sessionId: 'session-A',
        definitivelyNotStarted: true,
      });
      expect(bridge.updateTurnSkillLease).toHaveBeenLastCalledWith(
        'session-A',
        expect.any(String),
        'release',
      );
      expect(bridge.promptCalls).toHaveLength(0);
    });

    it('admits only a confirmed extension generation and binds retries to it', async () => {
      const bridge = fakeBridge();
      const digest = 'c'.repeat(64);
      bridge.updateTurnSkillLease = vi.fn(
        async (_session, _key, action, _digest, generation) => {
          if (action === 'prepare' && generation === 7)
            return { digest, extensionGeneration: 7 };
          if (action === 'prepare' && generation === 5)
            return { unsupportedExtensionComponent: true as const };
          return {};
        },
      );
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        primaryWorkspaceTrusted: true,
      });
      const sid = 'session-A';
      const submit = (generation: number, idempotencyKey: string) =>
        request(app)
          .post(`/session/${sid}/prompt`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [{ type: 'text', text: 'extension prompt' }],
            pinSkills: true,
            pinExtensions: true,
            expectedExtensionGeneration: generation,
            idempotencyKey,
          });
      const unmanaged = await submit(5, 'unmanaged');
      expect(unmanaged.status).toBe(409);
      expect(unmanaged.body).toMatchObject({
        code: 'turn_extension_component_unsupported',
        sessionId: sid,
        definitivelyNotStarted: true,
      });
      const unavailable = await submit(6, 'not-admitted');
      expect(unavailable.status).toBe(409);
      expect(unavailable.body).toMatchObject({
        code: 'turn_extension_generation_unavailable',
        sessionId: sid,
        definitivelyNotStarted: true,
      });
      expect(bridge.promptCalls).toHaveLength(0);
      const first = await submit(7, 'same');
      expect(first.status).toBe(202);
      expect(first.body.extensionGeneration).toBe(7);
      expect((await submit(7, 'same')).body).toMatchObject({
        extensionGeneration: 7,
        promptId: first.body.promptId,
        deduplicated: true,
      });
      expect((await submit(8, 'same')).status).toBe(409);
      expect(bridge.promptCalls).toHaveLength(1);
    });

    it('replays the pinned admission cursor after later events and fences an epoch change', async () => {
      let cursor = 3;
      let epoch = 'first-epoch';
      const bridge = fakeBridge({
        getSessionLastEventIdImpl: () => cursor,
        getSessionEventEpochImpl: () => epoch,
      });
      bridge.updateTurnSkillLease = vi.fn(async () => ({
        digest: 'a'.repeat(64),
      }));
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        primaryWorkspaceTrusted: true,
      });
      const submit = () =>
        request(app)
          .post('/session/session-A/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            pinSkills: true,
            idempotencyKey: 'pin-replay-cursor',
            prompt: [{ type: 'text', text: 'hello' }],
          });
      const first = await submit();
      expect(first.status).toBe(202);
      cursor = 10;
      const replay = await submit();
      expect(replay.body).toMatchObject({
        promptId: first.body.promptId,
        lastEventId: 3,
        eventEpoch: epoch,
        deduplicated: true,
      });
      epoch = 'another-epoch';
      const stale = await submit();
      expect(stale.status).toBe(409);
      expect(stale.body.code).toBe('turn_skill_receipt_conflict');
      expect(stale.body.definitivelyNotStarted).toBeUndefined();
      expect(bridge.promptCalls).toHaveLength(1);
    });

    it('pins one skill snapshot for concurrent retries and returns its original receipt', async () => {
      const digest = 'a'.repeat(64);
      const bridge = fakeBridge();
      let completeCapture!: () => void;
      const capturing = new Promise<void>((resolve) => {
        completeCapture = resolve;
      });
      const update = vi.fn(
        async (_session: string, _key: string, action: string) => {
          if (action === 'prepare') {
            await capturing;
            return { digest };
          }
          return {};
        },
      );
      bridge.updateTurnSkillLease = update;
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        primaryWorkspaceTrusted: true,
      });
      const capability = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(capability.body.features).toContain('turn_skill_file_snapshot');
      const body = {
        prompt: [{ type: 'text', text: 'pinned' }],
        pinSkills: true,
        idempotencyKey: 'pin-1',
        expectedSkillDigest: digest,
      };
      const submit = (params = body) =>
        request(app)
          .post('/session/session-A/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send(params);
      const first = submit().then((response) => response);
      const retry = submit().then((response) => response);
      try {
        await vi.waitFor(() => expect(update).toHaveBeenCalled());
      } finally {
        completeCapture();
      }
      const receipts = await Promise.all([first, retry]);
      expect(receipts.map((r) => r.status)).toEqual([202, 202]);
      expect(receipts.map((r) => r.body.skillDigest)).toEqual([digest, digest]);
      expect(new Set(receipts.map((r) => r.body.promptId)).size).toBe(1);
      expect(receipts.filter((r) => r.body.deduplicated)).toHaveLength(1);
      expect(
        update.mock.calls.filter(([, , action]) => action === 'prepare'),
      ).toHaveLength(1);
      expect(bridge.promptCalls).toHaveLength(1);
      expect(bridge.promptCalls[0]?.req).not.toHaveProperty('pinSkills');
      expect(bridge.promptCalls[0]?.req).not.toHaveProperty(
        'expectedSkillDigest',
      );

      const wrong = await submit({
        ...body,
        expectedSkillDigest: 'b'.repeat(64),
      });
      expect(wrong.status).toBe(409);
      expect(wrong.body.code).toBe('turn_skill_receipt_conflict');
      const differentPayload = await submit({
        ...body,
        prompt: [{ type: 'text', text: 'other' }],
      });
      expect(differentPayload.status).toBe(409);
      const mismatchedNew = await submit({
        ...body,
        idempotencyKey: 'pin-other',
        expectedSkillDigest: 'b'.repeat(64),
      });
      expect(mismatchedNew.status).toBe(409);
      expect(mismatchedNew.body.code).toBe('turn_skill_digest_mismatch');
      expect(bridge.promptCalls).toHaveLength(1);
    });

    it('returns exact retirement identities, busy refusal, and the stored receipt', async () => {
      const sessionId = 'session-A';
      const eventEpoch = '869de41b-bf9e-44ee-aa21-ab64a3af220a';
      const operationId = '4279fbbe-7845-49a8-87fe-9cd4cc61b19c';
      const pathName = `/session/${sessionId}/retirements/${operationId}`;
      const bridge = fakeBridge({
        getSessionEventEpochImpl: () => eventEpoch,
        summaryImpl: () => ({
          sessionId,
          workspaceCwd: WS_BOUND,
          createdAt: '2026-11-01T00:00:00Z',
          clientCount: 1,
          hasActivePrompt: false,
        }),
      });
      let busy = true;
      let fsyncPending = true;
      let received:
        | Awaited<ReturnType<NonNullable<typeof bridge.retireSessionIfIdle>>>
        | undefined;
      bridge.getSessionRetirement = (id, operation) =>
        id === sessionId && (!operation || operation === operationId)
          ? received
          : undefined;
      bridge.retireSessionIfIdle = vi.fn(async (identity) => {
        if (busy)
          throw Object.assign(new Error('held'), {
            code: 'session_retire_busy',
          });
        received = fsyncPending
          ? { ...identity, state: 'retiring', awaitingFenceSync: true }
          : { ...identity, state: 'retired' };
        return received;
      });
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        primaryWorkspaceTrusted: true,
      });
      const host = `127.0.0.1:${baseOpts.port}`;
      const caps = await request(app).get('/capabilities').set('Host', host);
      expect(caps.body.features).toContain('session_retire_if_idle');
      const status = await request(app)
        .get(`/session/${sessionId}/status`)
        .set('Host', host);
      expect(status.status).toBe(200);
      expect(status.body).toMatchObject({ sessionId, eventEpoch });
      const put = () =>
        request(app)
          .put(pathName)
          .set('Host', host)
          .send({ expectedEventEpoch: eventEpoch });
      const refused = await put();
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({
        sessionId,
        eventEpoch,
        operationId,
        definitivelyNotStarted: true,
        code: 'session_retire_busy',
      });
      expect((await request(app).get(pathName).set('Host', host)).status).toBe(
        404,
      );
      busy = false;
      const pending = await put();
      expect(pending.status).toBe(202);
      expect(pending.body).toEqual({
        sessionId,
        eventEpoch,
        operationId,
        state: 'retiring',
        awaitingFenceSync: true,
      });
      expect((await request(app).get(pathName).set('Host', host)).body).toEqual(
        pending.body,
      );
      expect(bridge.retireSessionIfIdle).toHaveBeenCalledTimes(2);
      fsyncPending = false;
      const accepted = await put();
      expect(accepted.status).toBe(200);
      expect(accepted.body).toEqual({
        sessionId,
        eventEpoch,
        operationId,
        state: 'retired',
      });
      expect((await put()).body).toEqual(accepted.body);
      expect((await request(app).get(pathName).set('Host', host)).body).toEqual(
        accepted.body,
      );
      expect(bridge.retireSessionIfIdle).toHaveBeenCalledTimes(3);
    });

    it('scopes idempotency keys per session (W4)', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const a = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: 'event' }],
          idempotencyKey: 'same-key',
        });
      const b = await request(app)
        .post('/session/session-B/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: 'event' }],
          idempotencyKey: 'same-key',
        });
      expect(a.status).toBe(202);
      expect(b.status).toBe(202);
      expect(b.body.promptId).not.toBe(a.body.promptId);
      expect(bridge.promptCalls).toHaveLength(2);
    });

    it('evicts the oldest key past the per-session idempotency ring bound (R2-4)', async () => {
      // The ring keeps the newest 128 keys per session. Evicting a live
      // key is the documented trade-off for bounding daemon-lifetime
      // growth: the evicted event re-admits instead of deduping forever.
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const post = (key: string) =>
        request(app)
          .post('/session/ring-key-bound-session/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [{ type: 'text', text: 'event' }],
            idempotencyKey: key,
          });
      const admitted: string[] = [];
      for (let i = 0; i < 129; i++) {
        const res = await post(`ring-key-${i}`);
        expect(res.status).toBe(202);
        expect(res.body.deduplicated).toBeUndefined();
        admitted.push(res.body.promptId);
      }
      // The first key fell out of the 128-key window: it re-admits fresh.
      const evicted = await post('ring-key-0');
      expect(evicted.status).toBe(202);
      expect(evicted.body.deduplicated).toBeUndefined();
      expect(evicted.body.promptId).not.toBe(admitted[0]);
      // The newest keys still dedupe into their original admissions.
      for (const i of [127, 128]) {
        const retry = await post(`ring-key-${i}`);
        expect(retry.status).toBe(202);
        expect(retry.body.deduplicated).toBe(true);
        expect(retry.body.promptId).toBe(admitted[i]);
      }
      // Re-admitting ring-key-0 pushed ring-key-1 out: FIFO, not LRU.
      const nextEvicted = await post('ring-key-1');
      expect(nextEvicted.status).toBe(202);
      expect(nextEvicted.body.deduplicated).toBeUndefined();
      expect(nextEvicted.body.promptId).not.toBe(admitted[1]);
      // 129 admissions + 2 re-admissions; deduped retries never reach the
      // bridge.
      expect(bridge.promptCalls).toHaveLength(131);
    });

    // 1027 sequential HTTP round-trips: above the I/O-bound default.
    it('evicts the oldest session past the idempotency session bound (R2-4)', async () => {
      // The ring spans at most 1024 sessions; admitting a new session
      // evicts the oldest one's keys (the documented trade-off), so its
      // retry re-admits instead of deduping into an evicted admission.
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const post = (sessionId: string) =>
        request(app)
          .post(`/session/${sessionId}/prompt`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [{ type: 'text', text: 'event' }],
            idempotencyKey: 'ring-shared-key',
          });
      const first = await post('ring-session-0');
      expect(first.status).toBe(202);
      expect(first.body.deduplicated).toBeUndefined();
      let newestPromptId = '';
      for (let i = 1; i <= 1024; i++) {
        const res = await post(`ring-session-${i}`);
        expect(res.status).toBe(202);
        expect(res.body.deduplicated).toBeUndefined();
        if (i === 1024) newestPromptId = res.body.promptId;
      }
      // The oldest session was evicted: its key re-admits fresh.
      const evicted = await post('ring-session-0');
      expect(evicted.status).toBe(202);
      expect(evicted.body.deduplicated).toBeUndefined();
      expect(evicted.body.promptId).not.toBe(first.body.promptId);
      // The newest session still dedupes into its original admission.
      const newest = await post('ring-session-1024');
      expect(newest.status).toBe(202);
      expect(newest.body.deduplicated).toBe(true);
      expect(newest.body.promptId).toBe(newestPromptId);
    }, 60_000);

    it('rejects a malformed idempotency key (W4)', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      for (const key of ['', 42, 'x'.repeat(201)]) {
        const res = await request(app)
          .post('/session/session-A/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [{ type: 'text', text: 'event' }],
            idempotencyKey: key,
          });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_idempotency_key');
      }
      expect(bridge.promptCalls).toHaveLength(0);
    });

    it('forgets the idempotency key when admission rejects deferred (B-F1)', async () => {
      // A bridge that rejects AFTER returning (the legacy closing-session
      // shape) never enqueued the prompt. The remembered key must be
      // removed, or a retry would dedupe into a phantom admission and the
      // event would be silently lost instead of waking the session.
      const bridge = fakeBridge({
        promptImpl: () =>
          Promise.reject(
            new SessionNotFoundError(
              'session-A',
              'The session is closing; retry after close completes',
              'session_closing',
            ),
          ),
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const post = () =>
        request(app)
          .post('/session/session-A/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [{ type: 'text', text: 'event' }],
            idempotencyKey: 'phantom-key',
          });
      const first = await post();
      expect(first.status).toBe(202);
      // Retry until the deferred rejection handler forgets the key: a fixed
      // sleep flakes under load. Deduped retries never reach the bridge, so
      // promptCalls still ends at 2; a broken forget exhausts the loop and
      // fails the assertion below.
      let retry = await post();
      for (let i = 0; i < 100 && retry.body.deduplicated === true; i++) {
        await new Promise((r) => setTimeout(r, 10));
        retry = await post();
      }
      // The retry must reach admission again, not dedupe into the phantom.
      expect(retry.status).toBe(202);
      expect(retry.body.deduplicated).toBeUndefined();
      expect(bridge.promptCalls).toHaveLength(2);
    });

    it('rejects a closing session synchronously without remembering the key (B-F1)', async () => {
      const bridge = fakeBridge({
        promptImpl: () => {
          throw new SessionNotFoundError(
            'session-A',
            'The session is closing; retry after close completes',
            'session_closing',
          );
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const first = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: 'event' }],
          idempotencyKey: 'closing-key',
        });
      // Synchronous admission failure: 404 BEFORE any 202, so the relay
      // wakes the session and retries instead of marking a phantom delivery.
      expect(first.status).toBe(404);
      const retry = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: 'event' }],
          idempotencyKey: 'closing-key',
        });
      expect(retry.status).toBe(404);
      expect(retry.body.deduplicated).toBeUndefined();
    });

    it('rejects an unreleased standalone binding synchronously with 409 before any 202 (R9-B1)', async () => {
      // The bridge's reserved-standalone working-directory check throws
      // synchronously (admission contract): the route must answer 409
      // working_directory_missing BEFORE any 202, so the channel relay
      // defers instead of consuming a phantom acceptance, and no
      // idempotency key is remembered.
      const bridge = fakeBridge({
        promptImpl: () => {
          throw new RequestError(
            -32004,
            'The standalone working directory is missing.',
            { errorKind: 'working_directory_missing' },
          );
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const first = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: 'event' }],
          idempotencyKey: 'standalone-sync-key',
        });
      expect(first.status).toBe(409);
      expect(first.body.code).toBe('working_directory_missing');
      expect(first.body.retryable).toBe(true);
      const retry = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: 'event' }],
          idempotencyKey: 'standalone-sync-key',
        });
      expect(retry.status).toBe(409);
      expect(retry.body.deduplicated).toBeUndefined();
      expect(bridge.promptCalls).toHaveLength(2);
    });

    it('forgets the idempotency key on any pre-admission deferred rejection (R2-A2)', async () => {
      // Defense-in-depth: a custom bridge can still reject deferred with a
      // plain Error (the built-in standalone working-directory check now
      // throws synchronously). The forget must key off the admission
      // signal, not the error type, or the phantom key survives and a
      // retry dedupes into a non-admission.
      const bridge = fakeBridge({
        promptImpl: () =>
          Promise.reject(
            new Error('The standalone working directory is missing.'),
          ),
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const post = () =>
        request(app)
          .post('/session/session-A/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [{ type: 'text', text: 'event' }],
            idempotencyKey: 'standalone-key',
          });
      const first = await post();
      expect(first.status).toBe(202);
      // Retry until the deferred rejection handler forgets the key (a fixed
      // sleep flakes under load); a broken forget exhausts the loop.
      let retry = await post();
      for (let i = 0; i < 100 && retry.body.deduplicated === true; i++) {
        await new Promise((r) => setTimeout(r, 10));
        retry = await post();
      }
      expect(retry.status).toBe(202);
      expect(retry.body.deduplicated).toBeUndefined();
      expect(bridge.promptCalls).toHaveLength(2);
    });

    it('keeps the idempotency key when an admitted turn fails (R2-A2)', async () => {
      // The admission signal fired: the prompt WAS enqueued and the turn
      // then failed. Forgetting the key here would let a retry re-inject
      // the same event as a second turn.
      const bridge = fakeBridge({
        promptImpl: (_sessionId, _req, _signal, context) => {
          context?.onPromptAdmitted?.();
          return Promise.reject(new Error('turn failed after admission'));
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const first = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: 'event' }],
          idempotencyKey: 'turn-failure-key',
        });
      expect(first.status).toBe(202);
      await new Promise((r) => setTimeout(r, 20));
      const retry = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: 'event' }],
          idempotencyKey: 'turn-failure-key',
        });
      expect(retry.status).toBe(202);
      expect(retry.body.deduplicated).toBe(true);
      expect(bridge.promptCalls).toHaveLength(1);
    });

    it('passes client identity and promptId context into bridge.sendPrompt', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ prompt: [{ type: 'text', text: 'hi' }] });
      expect(res.status).toBe(202);
      await new Promise((r) => setTimeout(r, 20));
      expect(bridge.promptCalls[0]?.context).toMatchObject({
        clientId: 'client-1',
      });
      expect(bridge.promptCalls[0]?.context?.promptId).toBe(res.body.promptId);
    });

    it('accepts channel display text only from the workspace worker', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const workspace = realpathSync(process.cwd());
      const token = 'channel-worker-prompt-token';
      registerChannelWorkerPromptAuthorization(token, workspace);
      try {
        const forged = await request(app)
          .post('/session/session-A/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [{ type: 'text', text: 'model text' }],
            _meta: {
              [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: 'forged',
              [CHANNEL_PROMPT_DISPLAY_TEXT_META_KEY]: 'forged display',
            },
          });
        const trusted = await request(app)
          .post('/session/session-A/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [{ type: 'text', text: 'model text' }],
            _meta: {
              [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: token,
              [CHANNEL_PROMPT_DISPLAY_TEXT_META_KEY]: 'visible text',
            },
          });

        expect(forged.status).toBe(202);
        expect(trusted.status).toBe(202);
        expect(
          bridge.promptCalls[0]?.context?.promptDisplayText,
        ).toBeUndefined();
        expect(bridge.promptCalls[1]?.context?.promptDisplayText).toBe(
          'visible text',
        );
        for (const call of bridge.promptCalls) {
          expect(call.req._meta ?? {}).not.toHaveProperty(
            CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY,
          );
          expect(call.req._meta ?? {}).not.toHaveProperty(
            CHANNEL_PROMPT_DISPLAY_TEXT_META_KEY,
          );
        }
      } finally {
        revokeChannelWorkerPromptAuthorization(token);
      }
    });

    it('requires explicit submission provenance and never upgrades a rejected worker', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const cases = [
        { meta: undefined, expected: undefined },
        {
          meta: { 'qwen.daemon.submittedPrompt': 'forged' },
          expected: undefined,
        },
        {
          meta: { 'qwen.submittedPrompt': ' original question\n' },
          expected: ' original question\n',
        },
        { meta: { 'qwen.submittedPrompt': 42 }, expected: undefined },
        {
          meta: {
            'qwen.submittedPrompt': 'label',
            [CHANNEL_PROMPT_META_KEY]: true,
          },
          expected: undefined,
        },
        {
          meta: {
            'qwen.submittedPrompt': 'label',
            [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: 'revoked-worker',
          },
          expected: undefined,
        },
        {
          meta: {
            'qwen.submittedPrompt': 'label',
            'qwen.daemon.promptDisplayText': 'label',
          },
          expected: undefined,
        },
      ];
      for (const { meta, expected } of cases) {
        const result = await request(app)
          .post('/session/session-A/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [{ type: 'text', text: 'request wrapper' }],
            ...(meta ? { _meta: meta } : {}),
          });
        expect(result.status).toBe(202);
        const call = bridge.promptCalls.at(-1);
        expect(call?.context?.submittedPrompt).toBe(expected);
        expect(call?.req._meta ?? {}).not.toHaveProperty(
          'qwen.submittedPrompt',
        );
        expect(call?.req._meta ?? {}).not.toHaveProperty(
          'qwen.daemon.submittedPrompt',
        );
      }
    });

    it('accepts channel-prompt classification only from the workspace worker', async () => {
      // `qwen.channel.prompt` opts a turn out of loop-detected rejection;
      // a forged key from an unauthorized caller must be dropped at the
      // route (and again at the bridge admission strip), never reaching
      // the trusted prompt context.
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const workspace = realpathSync(process.cwd());
      const token = 'channel-worker-classification-token';
      registerChannelWorkerPromptAuthorization(token, workspace);
      try {
        const forged = await request(app)
          .post('/session/session-A/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [{ type: 'text', text: 'hi' }],
            _meta: { [CHANNEL_PROMPT_META_KEY]: true },
          });
        const forgedWithBadToken = await request(app)
          .post('/session/session-A/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [{ type: 'text', text: 'hi' }],
            _meta: {
              [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: 'forged',
              [CHANNEL_PROMPT_META_KEY]: true,
            },
          });
        const trusted = await request(app)
          .post('/session/session-A/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [{ type: 'text', text: 'hi' }],
            _meta: {
              [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: token,
              [CHANNEL_PROMPT_META_KEY]: true,
            },
          });

        expect(forged.status).toBe(202);
        expect(forgedWithBadToken.status).toBe(202);
        expect(trusted.status).toBe(202);
        expect(bridge.promptCalls[0]?.context?.channelPrompt).toBeUndefined();
        expect(bridge.promptCalls[1]?.context?.channelPrompt).toBeUndefined();
        expect(bridge.promptCalls[2]?.context?.channelPrompt).toBe(true);
        for (const call of bridge.promptCalls) {
          expect(call.req._meta ?? {}).not.toHaveProperty(
            CHANNEL_PROMPT_META_KEY,
          );
        }
      } finally {
        revokeChannelWorkerPromptAuthorization(token);
      }
    });

    it('admits a foreign worker token only for an explicit bound relay (G3, R1-14)', async () => {
      // G3: bound delivery is cross-workspace, so the prompt route uses the
      // process-level relay check (token registered for ANY workspace) gated
      // on the target runtime's trust — not the old home===target equality.
      // R1-14: the widening is scoped to its reason — cross-workspace
      // classification additionally requires the bound-relay marker, so a
      // PLAIN prompt carrying a foreign worker token stays an ordinary
      // interactive prompt. A forged token must not classify either way.
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const token = 'channel-worker-cross-workspace-token';
      registerChannelWorkerPromptAuthorization(token, '/work/foreign-home');
      try {
        const forged = await request(app)
          .post('/session/session-A/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [{ type: 'text', text: 'hi' }],
            _meta: {
              [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: 'forged',
              [CHANNEL_PROMPT_META_KEY]: true,
            },
          });
        const plainForeign = await request(app)
          .post('/session/session-A/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [{ type: 'text', text: 'hi' }],
            _meta: {
              [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: token,
              [CHANNEL_PROMPT_META_KEY]: true,
              [CHANNEL_PROMPT_DISPLAY_TEXT_META_KEY]: 'benign transcript text',
            },
          });
        const relay = await request(app)
          .post('/session/session-A/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [{ type: 'text', text: 'hi' }],
            _meta: {
              [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: token,
              [CHANNEL_PROMPT_META_KEY]: true,
              [CHANNEL_BOUND_RELAY_META_KEY]: true,
            },
          });

        expect(forged.status).toBe(202);
        expect(plainForeign.status).toBe(202);
        expect(relay.status).toBe(202);
        expect(bridge.promptCalls[0]?.context?.channelPrompt).toBeUndefined();
        // The plain foreign prompt gets no channel classification and no
        // caller-supplied display projection.
        expect(bridge.promptCalls[1]?.context?.channelPrompt).toBeUndefined();
        expect(
          bridge.promptCalls[1]?.context?.promptDisplayText,
        ).toBeUndefined();
        expect(bridge.promptCalls[2]?.context?.channelPrompt).toBe(true);
        for (const call of bridge.promptCalls) {
          expect(call.req._meta ?? {}).not.toHaveProperty(
            CHANNEL_BOUND_RELAY_META_KEY,
          );
        }
      } finally {
        revokeChannelWorkerPromptAuthorization(token);
      }
    });

    it('classifies a channel prompt delivered into a different trusted workspace', async () => {
      // G3 end-to-end: the worker's home is the primary workspace, but the
      // bound session lives in a secondary trusted workspace. The relay
      // credential must survive the cross-workspace hop and classify the
      // turn on the owning (secondary) bridge, not the home bridge.
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge({
        summaryImpl: (sessionId) => ({
          sessionId,
          workspaceCwd: WS_DIFFERENT,
          createdAt: '2026-05-17T12:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
        }),
      });
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'ws-primary',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'ws-secondary',
          workspaceCwd: WS_DIFFERENT,
          primary: false,
          bridge: secondaryBridge,
        }),
      ]);
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge: primaryBridge, workspaceRegistry: registry },
      );
      const token = 'channel-worker-cross-workspace-delivery-token';
      registerChannelWorkerPromptAuthorization(token, WS_BOUND);
      try {
        const res = await request(app)
          .post('/session/session-cross-ws/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [{ type: 'text', text: 'hi' }],
            _meta: {
              [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: token,
              [CHANNEL_PROMPT_META_KEY]: true,
              [CHANNEL_BOUND_RELAY_META_KEY]: true,
            },
          });

        expect(res.status).toBe(202);
        expect(primaryBridge.promptCalls).toHaveLength(0);
        expect(secondaryBridge.promptCalls).toHaveLength(1);
        expect(secondaryBridge.promptCalls[0]?.context?.channelPrompt).toBe(
          true,
        );
      } finally {
        revokeChannelWorkerPromptAuthorization(token);
      }
    });

    it('rejects prompts to an untrusted non-primary workspace at the routing gate', async () => {
      // Regression guard for the PRE-EXISTING routing trust gate (not the
      // PR's classification gate): an untrusted non-primary owner is
      // rejected before classification runs, so the classification's own
      // trust conjunct is unreachable defense at this layer and cannot be
      // pinned by a route-level test. The relay-marker negative is pinned
      // by 'admits a foreign worker token only for an explicit bound relay'.
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge({
        summaryImpl: (sessionId) => ({
          sessionId,
          workspaceCwd: WS_DIFFERENT,
          createdAt: '2026-05-17T12:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
        }),
      });
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'ws-primary',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'ws-secondary',
          workspaceCwd: WS_DIFFERENT,
          primary: false,
          trusted: false,
          bridge: secondaryBridge,
        }),
      ]);
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge: primaryBridge, workspaceRegistry: registry },
      );
      const token = 'channel-worker-untrusted-target-token';
      registerChannelWorkerPromptAuthorization(token, WS_BOUND);
      try {
        const res = await request(app)
          .post('/session/session-untrusted/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [{ type: 'text', text: 'hi' }],
            _meta: {
              [CHANNEL_WORKER_PROMPT_AUTHORIZATION_META_KEY]: token,
              [CHANNEL_PROMPT_META_KEY]: true,
            },
          });

        expect(res.status).toBe(403);
        expect(res.body.code).toBe('untrusted_workspace');
        expect(primaryBridge.promptCalls).toHaveLength(0);
        expect(secondaryBridge.promptCalls).toHaveLength(0);
      } finally {
        revokeChannelWorkerPromptAuthorization(token);
      }
    });

    it('validates delivery and forwards it only through trusted prompt context', async () => {
      const bridge = fakeBridge();
      const channelDeliveryAuthorizations =
        new ChannelDeliveryAuthorizationStore();
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        channelDeliveryAuthorizations,
      });
      const delivery = {
        kind: 'channel',
        target: {
          channelName: 'dingtalk',
          type: 'user',
          id: 'user-1',
        },
      };
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: 'hi' }],
          delivery,
          _meta: { 'qwen.daemon.channelDelivery': { forged: true } },
        });

      expect(res.status).toBe(202);
      expect(bridge.promptCalls[0]?.req).not.toHaveProperty('delivery');
      expect(bridge.promptCalls[0]?.context).toMatchObject({
        promptId: res.body.promptId,
        channelDelivery: {
          deliveryId: res.body.promptId,
          target: delivery.target,
        },
      });
      expect(
        channelDeliveryAuthorizations.consume(realpathSync(process.cwd()), {
          sessionId: 'session-A',
          deliveryId: res.body.promptId,
          source: 'prompt',
          promptId: res.body.promptId,
          target: delivery.target as {
            channelName: string;
            type: 'user';
            id: string;
          },
        }),
      ).toBe(true);
    });

    it('rejects malformed prompt delivery before bridge admission', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: 'hi' }],
          delivery: {
            kind: 'channel',
            channelName: 'dingtalk',
            target: { type: 'user', id: 'user-1' },
          },
        });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('channel_delivery_invalid');
      expect(bridge.promptCalls).toHaveLength(0);
    });

    it('adds the generated promptId to the active daemon request span', async () => {
      const setAttribute = vi.fn();
      const getSpanSpy = vi.spyOn(trace, 'getSpan').mockReturnValue({
        setAttribute,
        spanContext: () => ({
          traceId: '1'.repeat(32),
          spanId: '2'.repeat(16),
          traceFlags: 1,
        }),
      } as unknown as Span);
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      try {
        const res = await request(app)
          .post('/session/session-A/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ prompt: [{ type: 'text', text: 'hi' }] });

        expect(res.status).toBe(202);
        expect(setAttribute).toHaveBeenCalledWith(
          'qwen-code.prompt_id',
          res.body.promptId,
        );
      } finally {
        getSpanSpy.mockRestore();
      }
    });

    it('400 when prompt body is missing', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});
      expect(res.status).toBe(400);
      expect(bridge.promptCalls).toHaveLength(0);
    });

    it('404 when bridge reports unknown session', async () => {
      const bridge = fakeBridge({
        getSessionLastEventIdImpl: (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/missing/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: 'hi' }] });
      expect(res.status).toBe(404);
      expect(res.body.sessionId).toBe('missing');
    });

    it('202 even when bridge errors asynchronously (turn_error event covers failure)', async () => {
      const bridge = fakeBridge({
        promptImpl: async () => {
          throw new Error('agent crashed');
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: 'hi' }] });
      expect(res.status).toBe(202);
      expect(res.body.promptId).toBeDefined();
    });

    it('400 without promptId when bridge rejects invalid client admission synchronously', async () => {
      const bridge = fakeBridge({
        promptImpl: () => {
          throw new InvalidClientIdError('session-A', 'client-stale');
        },
      });
      const daemonLog = fakeDaemonLog();
      const app = createServeApp(baseOpts, undefined, { bridge, daemonLog });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-stale')
        .send({ prompt: [{ type: 'text', text: 'hi' }] });

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_client_id',
        sessionId: 'session-A',
        clientId: 'client-stale',
      });
      expect(res.body.promptId).toBeUndefined();
      expect(daemonLog.warn).toHaveBeenCalledWith(
        'prompt admission rejected: invalid client id',
        expect.objectContaining({
          sessionId: 'session-A',
          clientId: 'client-stale',
        }),
      );
    });

    it('503 without promptId when bridge rejects prompt admission synchronously', async () => {
      const bridge = fakeBridge({
        promptImpl: () => {
          throw new PromptQueueFullError(5, 5, 'session-A');
        },
      });
      const daemonLog = fakeDaemonLog();
      const app = createServeApp(baseOpts, undefined, { bridge, daemonLog });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: 'hi' }] });

      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('5');
      expect(res.body).toMatchObject({
        code: 'prompt_queue_full',
        sessionId: 'session-A',
        limit: 5,
        pendingCount: 5,
      });
      expect(res.body.promptId).toBeUndefined();
      expect(daemonLog.warn).toHaveBeenCalledWith(
        'prompt admission rejected: queue full',
        expect.objectContaining({
          sessionId: 'session-A',
          limit: 5,
          pendingCount: 5,
        }),
      );
    });

    it('503 without promptId when a quarantined channel refuses the prompt', async () => {
      const bridge = fakeBridge({
        promptImpl: () => {
          throw new BridgeChannelQuarantinedError(
            'new_session_cleanup_failed',
            60,
            'prompts',
          );
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: 'hi' }] });

      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('60');
      expect(res.body).toMatchObject({
        code: 'acp_channel_unavailable',
        reason: 'new_session_cleanup_failed',
        retryable: true,
        error: expect.stringContaining('new prompts'),
      });
      expect(res.body.promptId).toBeUndefined();
    });

    it('passes an AbortSignal into bridge.sendPrompt', async () => {
      let signalDefined = false;
      let abortedAtCall = false;
      const bridge = fakeBridge({
        promptImpl: async (_sid, _req, signal) => {
          signalDefined = signal !== undefined;
          abortedAtCall = signal?.aborted ?? false;
          return { stopReason: 'end_turn' };
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: 'hi' }] });
      expect(res.status).toBe(202);
      await new Promise((r) => setTimeout(r, 20));
      expect(signalDefined).toBe(true);
      expect(abortedAtCall).toBe(false);
    });

    it('non-blocking prompt returns 202 and fires sendPrompt asynchronously', async () => {
      let promptResolve: (() => void) | undefined;
      const bridge = fakeBridge({
        promptImpl: async () =>
          new Promise((resolve) => {
            promptResolve = () => resolve({ stopReason: 'end_turn' });
          }),
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: 'hi' }] });
      expect(res.status).toBe(202);
      expect(bridge.promptCalls).toHaveLength(1);
      // Resolve the async prompt to clean up.
      promptResolve!();
      await new Promise((r) => setTimeout(r, 10));
    });
  });
});
