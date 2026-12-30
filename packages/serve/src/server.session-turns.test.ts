/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  expectFixtureIntervalsReleased,
  fakeBridge,
  baseOpts,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';
import type { FakeBridge } from './__tests__/server-test-fixture.js';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { SessionAttachmentStore } from '@qwen-code/acp-bridge/sessionAttachments';
import {
  InvalidClientIdError,
  SessionNotFoundError,
} from './acp-session-bridge.js';
import type { ServerResponse } from 'node:http';
import {
  PromptDeadlineExceededError,
  resolvePromptDeadlineMs,
} from './server.js';
import { runQwenServe } from './run-qwen-serve.js';
import type { RunHandle } from './run-qwen-serve.js';
import type { PromptResponse } from '@agentclientprotocol/sdk';
import { getActiveSseCount } from './routes/sse-events.js';
import {
  spyOnForcedSseStall,
  readSseUntilMarker,
} from './__tests__/server-sse-fixture.js';

describe('createServeApp', () => {
  describe('session attachments', () => {
    it('uploads chunked attachments through owner-bound routes and completes idempotently', async () => {
      const store = new SessionAttachmentStore();
      const bridge = fakeBridge();
      bridge.createSessionAttachmentUpload = vi.fn((_id, metadata, context) =>
        store.createUpload(metadata, context?.clientId),
      );
      bridge.appendSessionAttachmentUpload = vi.fn(
        (_id, uploadId, offset, data, context) =>
          store.appendUpload(uploadId, offset, data, context?.clientId),
      );
      bridge.completeSessionAttachmentUpload = vi.fn(
        (_id, uploadId, context, guard) =>
          store.completeUpload(
            uploadId,
            context?.clientId,
            guard ?? (() => {}),
          ),
      );
      bridge.cancelSessionAttachmentUpload = vi.fn((_id, uploadId, context) =>
        store.cancelUpload(uploadId, context?.clientId),
      );
      const app = createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const post = (url: string) =>
        request(app)
          .post(url)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1');
      try {
        const created = await post('/session/s-1/attachment-uploads').send({
          name: 'large.bin',
          mimeType: 'application/octet-stream',
          size: 524289,
        });
        expect(created.status).toBe(201);
        const url = `/session/s-1/attachment-uploads/${created.body.uploadId}`;
        const foreign = await post(`${url}/chunks?offset=0`)
          .set('X-Qwen-Client-Id', 'client-2')
          .set('Content-Type', 'application/octet-stream')
          .send(Buffer.from([1]));
        expect(foreign.status).toBe(404);
        expect(foreign.body.code).toBe('attachment_upload_not_found');
        expect(
          (
            await post(`${url}/chunks?offset=0`)
              .set('Content-Type', 'application/octet-stream')
              .send(Buffer.alloc(524288, 7))
          ).body,
        ).toEqual({ offset: 524288 });
        expect(await store.list()).toEqual([]);
        const last = await post(`${url}/chunks?offset=524288`)
          .set('Content-Type', 'application/octet-stream')
          .send(Buffer.from([8]));
        expect(last.status).toBe(200);
        const completed = await post(`${url}/complete`);
        expect(completed.status).toBe(200);
        expect((await post(`${url}/complete`)).body).toEqual(completed.body);
        expect(completed.body.size).toBe(524289);
        expect((await store.read(completed.body.attachmentId))?.data).toEqual(
          Buffer.concat([Buffer.alloc(524288, 7), Buffer.from([8])]),
        );
        const cancelled = await request(app)
          .delete(url)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('Authorization', 'Bearer secret')
          .set('X-Qwen-Client-Id', 'client-1');
        expect(cancelled.status).toBe(409);
        expect(cancelled.body.code).toBe('attachment_upload_completed');
        expect(bridge.createSessionAttachmentUpload).toHaveBeenCalledWith(
          's-1',
          expect.any(Object),
          { clientId: 'client-1' },
        );
        expect(bridge.appendSessionAttachmentUpload).toHaveBeenCalledWith(
          's-1',
          created.body.uploadId,
          0,
          expect.any(Buffer),
          { clientId: 'client-1' },
        );
        expect(bridge.completeSessionAttachmentUpload).toHaveBeenCalledWith(
          's-1',
          created.body.uploadId,
          { clientId: 'client-1' },
          expect.any(Function),
        );
        expect(bridge.cancelSessionAttachmentUpload).toHaveBeenCalledWith(
          's-1',
          created.body.uploadId,
          { clientId: 'client-1' },
        );
      } finally {
        await store.close();
      }
    });

    it('bounds chunk and metadata bodies and rejects malformed input before bridge calls', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const post = (url: string) =>
        request(app)
          .post(url)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('Authorization', 'Bearer secret');
      const base = '/session/s-1/attachment-uploads';
      expect(
        (
          await post(base).send({
            name: 'a'.repeat(5000),
            mimeType: 'text/plain',
            size: 1,
          })
        ).status,
      ).toBe(413);
      expect(
        (await post(base).set('Content-Type', 'application/json').send('{'))
          .status,
      ).toBe(400);
      expect((await post(base).send({ size: 1 })).status).toBe(400);
      expect(
        (
          await post(`${base}/id/chunks?offset=0`)
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.alloc(524289))
        ).status,
      ).toBe(413);
      expect(
        (
          await post(`${base}/id/chunks?offset=-1`)
            .set('Content-Type', 'application/octet-stream')
            .send(Buffer.from([1]))
        ).status,
      ).toBe(400);
      expect(
        (
          await post(`${base}/id/chunks?offset=0`)
            .set('Content-Type', 'text/plain')
            .send('a')
        ).status,
      ).toBe(415);
      const compressed = await post(`${base}/id/chunks?offset=0`)
        .set('Content-Type', 'application/octet-stream')
        .set('Content-Encoding', 'gzip')
        .send(Buffer.from([1]));
      expect(compressed.status).toBe(415);
      expect(compressed.body.code).toBe('invalid_attachment_upload_encoding');
      const unsupportedCharset = await post(base)
        .set('Content-Type', 'application/json; charset=iso-8859-1')
        .send('{"name":"a.txt","mimeType":"text/plain","size":1}');
      expect(unsupportedCharset.status).toBe(415);
      expect(unsupportedCharset.body.code).toBe(
        'invalid_attachment_upload_content_type',
      );
      expect(bridge.createSessionAttachmentUpload).not.toHaveBeenCalled();
      expect(bridge.appendSessionAttachmentUpload).not.toHaveBeenCalled();
      expect(
        (
          await request(app)
            .post(base)
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({ name: 'a.txt', mimeType: 'text/plain', size: 1 })
        ).status,
      ).toBe(401);
    });

    it('uploads session-scoped text attachments', async () => {
      const app = createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge: fakeBridge() },
      );
      const uploaded = await request(app)
        .post('/session/s-1/attachments')
        .query({ name: 'notes 你好.txt' })
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('Content-Type', 'text/plain')
        .send(Buffer.from('hello'));

      expect(uploaded.status).toBe(201);
      expect(uploaded.body).toEqual({
        type: 'resource',
        attachmentId: 'notes 你好.txt',
        mimeType: 'text/plain',
        size: 5,
      });
    });

    it('uploads empty files', async () => {
      const app = createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge: fakeBridge() },
      );
      const uploaded = await request(app)
        .post('/session/s-1/attachments')
        .query({ name: 'empty.txt' })
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('Content-Type', 'text/plain')
        .set('Content-Length', '0')
        .send(Buffer.alloc(0));

      expect(uploaded.status).toBe(201);
      expect(uploaded.body).toEqual({
        type: 'resource',
        attachmentId: 'empty.txt',
        mimeType: 'text/plain',
        size: 0,
      });
    });

    it('rejects empty images as a bad request', async () => {
      const app = createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge: fakeBridge() },
      );
      const uploaded = await request(app)
        .post('/session/s-1/attachments')
        .query({ name: 'empty.png' })
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('Content-Type', 'image/png')
        .set('Content-Length', '0')
        .send(Buffer.alloc(0));

      expect(uploaded.status).toBe(400);
      expect(uploaded.body).toEqual({
        error: 'Image attachments cannot be empty',
      });
    });

    it('accepts attachment uploads through case-insensitive routes', async () => {
      const app = createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge: fakeBridge() },
      );
      const uploaded = await request(app)
        .post('/SESSION/s-1/ATTACHMENTS')
        .query({ name: 'notes.txt' })
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('Content-Type', 'text/plain')
        .send(Buffer.from('hello'));

      expect(uploaded.status).toBe(201);
      expect(uploaded.body).toMatchObject({
        type: 'resource',
        attachmentId: 'notes.txt',
      });
    });

    it('uploads session-scoped JSON attachments as raw bytes', async () => {
      const app = createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge: fakeBridge() },
      );
      const uploaded = await request(app)
        .post('/session/s-1/attachments')
        .query({ name: 'data.json' })
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('Content-Type', 'application/json')
        .send('{"enabled":true}');

      expect(uploaded.status).toBe(201);
      expect(uploaded.body).toEqual({
        type: 'resource',
        attachmentId: 'data.json',
        mimeType: 'application/json',
        size: 16,
      });
    });

    it('uploads and reads session-scoped binary media', async () => {
      expectFixtureIntervalsReleased();
      const app = createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge: fakeBridge() },
      );
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
      const uploaded = await request(app)
        .post('/session/s-1/attachments')
        .query({ name: 'image.png' })
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('Content-Type', 'image/png')
        .send(bytes);

      expect(uploaded.status).toBe(201);
      expect(uploaded.body).toEqual({
        type: 'image',
        attachmentId: 'image.png',
        mimeType: 'image/png',
        size: bytes.length,
      });

      const downloaded = await request(app)
        .get('/session/s-1/attachments/image.png')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .buffer(true);
      expect(downloaded.status).toBe(200);
      expect(downloaded.headers['content-type']).toBe('image/png');
      expect(downloaded.body).toEqual(bytes);

      const removed = await request(app)
        .delete('/session/s-1/attachments/image.png')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(removed.status).toBe(200);
      expect(removed.body).toEqual({ removed: true });

      const missing = await request(app)
        .get('/session/s-1/attachments/image.png')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(missing.status).toBe(404);
    });

    it('lists session-scoped attachments', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      await request(app)
        .post('/session/s-1/attachments')
        .query({ name: 'notes.txt' })
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('Content-Type', 'text/plain')
        .send('hello');
      await request(app)
        .post('/session/s-1/attachments')
        .query({ name: 'image.png' })
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('Content-Type', 'image/png')
        .send(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      const listed = await request(app)
        .get('/session/s-1/attachments')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(listed.status).toBe(200);
      expect(listed.body).toEqual({
        attachments: [
          {
            type: 'resource',
            attachmentId: 'notes.txt',
            mimeType: 'text/plain',
            size: 5,
          },
          {
            type: 'image',
            attachmentId: 'image.png',
            mimeType: 'image/png',
            size: 4,
          },
        ],
      });
      expect(bridge.sessionAttachmentListCalls).toEqual(['s-1']);
    });

    it('requires a name for uploads', async () => {
      const app = createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge: fakeBridge() },
      );
      const response = await request(app)
        .post('/session/s-1/attachments')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('Content-Type', 'text/plain')
        .send(Buffer.from([1]));

      expect(response.status).toBe(400);
    });

    it('rejects repeated attachment name query parameters', async () => {
      const app = createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge: fakeBridge() },
      );
      const response = await request(app)
        .post('/session/s-1/attachments')
        .query({ name: ['one.txt', 'two.txt'] })
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('Content-Type', 'text/plain')
        .send('hello');

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error:
          'request body, Content-Type, and name query parameter are required',
      });
    });

    it('maps attachment name and Content-Type mismatches to 400', async () => {
      const bridge = fakeBridge();
      bridge.storeSessionAttachment = vi.fn(async () => {
        throw new TypeError('Attachment name and Content-Type do not match');
      });
      const app = createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const response = await request(app)
        .post('/session/s-1/attachments')
        .query({ name: 'screenshot.png' })
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('Content-Type', 'text/plain')
        .send('hello');

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: 'Attachment name and Content-Type do not match',
      });
    });

    it('uploads SVG as an ordinary file resource', async () => {
      const app = createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge: fakeBridge() },
      );
      const response = await request(app)
        .post('/session/s-1/attachments')
        .query({ name: 'image.svg' })
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('Content-Type', 'image/svg+xml')
        .send(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'));

      expect(response.status).toBe(201);
      expect(response.body).toEqual({
        type: 'resource',
        attachmentId: 'image.svg',
        mimeType: 'image/svg+xml',
        size: Buffer.byteLength(
          '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
        ),
      });
    });

    it('serves stored media with download-safe headers', async () => {
      const app = createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge: fakeBridge() },
      );
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
      const uploaded = await request(app)
        .post('/session/s-1/attachments')
        .query({ name: 'image.png' })
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('Content-Type', 'image/png')
        .send(bytes);
      expect(uploaded.status).toBe(201);

      const downloaded = await request(app)
        .get('/session/s-1/attachments/image.png')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .buffer(true);
      expect(downloaded.status).toBe(200);
      expect(downloaded.headers['content-disposition']).toBe('attachment');
      expect(downloaded.headers['x-content-type-options']).toBe('nosniff');
    });

    it('reports the media route 8 MiB body limit accurately', async () => {
      const app = createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge: fakeBridge() },
      );
      const response = await request(app)
        .post('/session/s-1/attachments')
        .query({ name: 'image.png' })
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('Content-Type', 'image/png')
        .send(Buffer.alloc(8 * 1024 * 1024 + 1));

      expect(response.status).toBe(413);
      expect(response.body).toEqual({
        error: 'Request body too large (max 8 MiB)',
      });
    });
  });

  describe('POST /session/:id/mid-turn-message', () => {
    const midTurnPost = (
      app: ReturnType<typeof createServeApp>,
      sessionId: string,
      body: Record<string, unknown>,
      clientId?: string,
    ) => {
      const r = request(app)
        .post(`/session/${sessionId}/mid-turn-message`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      if (clientId !== undefined) r.set('X-Qwen-Client-Id', clientId);
      return r.send(body);
    };
    const midTurnApp = (bridge: FakeBridge) =>
      createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge },
      );

    it('200 { accepted: true } and forwards the message, client id, and message id', async () => {
      const bridge = fakeBridge();
      const res = await midTurnPost(
        midTurnApp(bridge),
        's-1',
        { message: '  hello  ', messageId: 'client-mid-1' },
        'client-9',
      );
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        accepted: true,
        messageId: 'mid-default',
      });
      // Trimmed before enqueue, and the client id is forwarded for the bridge's
      // ownership check + originator stamping.
      expect(bridge.enqueueMidTurnCalls).toEqual([
        {
          sessionId: 's-1',
          message: 'hello',
          context: { clientId: 'client-9' },
          messageId: 'client-mid-1',
          options: { rejectIfIdle: true },
        },
      ]);
    });

    it('forwards an id-less push with messageId undefined', async () => {
      // The web-shell legacy branch posts without a messageId; the route must
      // forward `undefined` (not the raw body value) so the bridge mints an id.
      const bridge = fakeBridge();
      const res = await midTurnPost(
        midTurnApp(bridge),
        's-1',
        { message: 'hi' },
        'client-9',
      );
      expect(res.status).toBe(200);
      expect(bridge.enqueueMidTurnCalls).toEqual([
        {
          sessionId: 's-1',
          message: 'hi',
          context: { clientId: 'client-9' },
          options: { rejectIfIdle: true },
        },
      ]);
    });

    it('rejects an in-flight enqueue that reaches an idle session', async () => {
      const bridge = fakeBridge({
        enqueueMidTurnImpl: (
          _sessionId,
          _message,
          _context,
          _messageId,
          options,
        ) =>
          options?.rejectIfIdle
            ? { accepted: false, reason: 'session_idle' }
            : { accepted: true },
      });

      const res = await midTurnPost(midTurnApp(bridge), 's-1', {
        message: 'late steering',
        messageId: 'late-steering-1',
      });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ accepted: false, reason: 'session_idle' });
      expect(bridge.enqueueMidTurnCalls[0]?.options).toEqual({
        rejectIfIdle: true,
      });
    });

    it.each([[''], [123], ['x'.repeat(129)]])(
      '400 when `messageId` is invalid: %j',
      async (messageId) => {
        const bridge = fakeBridge();
        const res = await midTurnPost(midTurnApp(bridge), 's-1', {
          message: 'hi',
          messageId,
        });
        expect(res.status).toBe(400);
        expect(bridge.enqueueMidTurnCalls).toEqual([]);
      },
    );

    it('200 { accepted: false } when the bridge rejects admission', async () => {
      const bridge = fakeBridge({
        enqueueMidTurnImpl: () => ({ accepted: false }),
      });
      const res = await midTurnPost(midTurnApp(bridge), 's-1', {
        message: 'later',
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ accepted: false });
    });

    it('400 when `message` is missing', async () => {
      const bridge = fakeBridge();
      const res = await midTurnPost(midTurnApp(bridge), 's-1', {});
      expect(res.status).toBe(400);
      expect(bridge.enqueueMidTurnCalls).toEqual([]);
    });

    it('400 when `message` is whitespace-only', async () => {
      const bridge = fakeBridge();
      const res = await midTurnPost(midTurnApp(bridge), 's-1', {
        message: '   ',
      });
      expect(res.status).toBe(400);
      expect(bridge.enqueueMidTurnCalls).toEqual([]);
    });

    it('forwards validated media blocks to the bridge', async () => {
      const bridge = fakeBridge();
      const res = await midTurnPost(midTurnApp(bridge), 's-1', {
        message: 'see this',
        content: [{ type: 'image', data: 'aW1n', mimeType: 'image/png' }],
      });
      expect(res.status).toBe(200);
      expect(bridge.enqueueMidTurnCalls).toEqual([
        {
          sessionId: 's-1',
          message: 'see this',
          options: {
            rejectIfIdle: true,
            content: [{ type: 'image', data: 'aW1n', mimeType: 'image/png' }],
          },
        },
      ]);
    });

    it('forwards inline resource blocks to the bridge', async () => {
      const bridge = fakeBridge();
      const resource = {
        type: 'resource',
        resource: {
          uri: 'attachment:///notes.txt',
          mimeType: 'text/plain',
          text: 'hello',
        },
      };
      const res = await midTurnPost(midTurnApp(bridge), 's-1', {
        message: 'read this',
        content: [resource],
      });

      expect(res.status).toBe(200);
      expect(bridge.enqueueMidTurnCalls).toEqual([
        {
          sessionId: 's-1',
          message: 'read this',
          options: { rejectIfIdle: true, content: [resource] },
        },
      ]);
    });

    it('admits an empty message when media blocks are present', async () => {
      const bridge = fakeBridge();
      const res = await midTurnPost(midTurnApp(bridge), 's-1', {
        message: '',
        content: [{ type: 'image', data: 'aW1n', mimeType: 'image/png' }],
      });
      expect(res.status).toBe(200);
      expect(bridge.enqueueMidTurnCalls).toHaveLength(1);
    });

    it.each([
      ['not an array', { message: 'hi', content: 'nope' }],
      ['empty array', { message: 'hi', content: [] }],
      ['non-object block', { message: 'hi', content: ['block'] }],
      [
        'unknown block type',
        { message: 'hi', content: [{ type: 'text', text: 'hi' }] },
      ],
      [
        'missing data',
        { message: 'hi', content: [{ type: 'image', mimeType: 'image/png' }] },
      ],
      [
        'resource with both text and blob',
        {
          message: 'hi',
          content: [
            {
              type: 'resource',
              resource: {
                uri: 'attachment:///notes.txt',
                text: 'hello',
                blob: 'aGVsbG8=',
              },
            },
          ],
        },
      ],
      [
        'mismatched mimeType',
        {
          message: 'hi',
          content: [{ type: 'image', data: 'aW1n', mimeType: 'audio/mp3' }],
        },
      ],
    ])('400 when `content` is invalid: %s', async (_label, body) => {
      const bridge = fakeBridge();
      const res = await midTurnPost(midTurnApp(bridge), 's-1', body);
      expect(res.status).toBe(400);
      expect(bridge.enqueueMidTurnCalls).toEqual([]);
    });

    it.each([
      ['exact', 'image/svg+xml'],
      ['parameter suffix', 'image/svg+xml;charset=utf-8'],
      ['uppercase', 'image/SVG+XML'],
    ])(
      '400 when `content` carries an SVG block: %s (raster-only policy)',
      async (_label, mimeType) => {
        // SVG files are ordinary resources, but an inline image block must
        // reject spelling variants that could bypass an exact-string match.
        const bridge = fakeBridge();
        const res = await midTurnPost(midTurnApp(bridge), 's-1', {
          message: 'hi',
          content: [{ type: 'image', data: 'PHN2Zz4=', mimeType }],
        });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('SVG images are not supported');
        expect(bridge.enqueueMidTurnCalls).toEqual([]);
      },
    );

    it('forwards reference-form attachment blocks to the bridge verbatim', async () => {
      const bridge = fakeBridge();
      const res = await midTurnPost(midTurnApp(bridge), 's-1', {
        message: 'see this',
        content: [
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
      expect(res.status).toBe(200);
      expect(bridge.enqueueMidTurnCalls).toEqual([
        {
          sessionId: 's-1',
          message: 'see this',
          options: {
            rejectIfIdle: true,
            content: [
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
          },
        },
      ]);
    });

    it('400 when the trimmed message exceeds the 16 KB cap', async () => {
      const bridge = fakeBridge();
      const res = await midTurnPost(midTurnApp(bridge), 's-1', {
        message: 'x'.repeat(16 * 1024 + 1),
      });
      expect(res.status).toBe(400);
      expect(bridge.enqueueMidTurnCalls).toEqual([]);
    });

    it('400 when `content` carries more than 256 media blocks', async () => {
      // Media blocks are resolved into inline bytes at dispatch; an unbounded
      // array amplifies one small request into gigabytes of heap.
      const bridge = fakeBridge();
      const res = await midTurnPost(midTurnApp(bridge), 's-1', {
        message: 'hi',
        content: Array.from({ length: 257 }, () => ({
          type: 'image',
          data: 'aW1n',
          mimeType: 'image/png',
        })),
      });
      expect(res.status).toBe(400);
      expect(bridge.enqueueMidTurnCalls).toEqual([]);
    });

    it('maps a bridge SessionNotFoundError to 404', async () => {
      const bridge = fakeBridge({
        enqueueMidTurnImpl: (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const res = await midTurnPost(midTurnApp(bridge), 'missing', {
        message: 'hi',
      });
      expect(res.status).toBe(404);
      expect(res.body.sessionId).toBe('missing');
    });

    it('400 on a malformed X-Qwen-Client-Id (never reaches the bridge)', async () => {
      const bridge = fakeBridge();
      const res = await midTurnPost(
        midTurnApp(bridge),
        's-1',
        { message: 'hi' },
        'bad client id with spaces',
      );
      expect(res.status).toBe(400);
      expect(bridge.enqueueMidTurnCalls).toEqual([]);
    });

    it('maps a bridge InvalidClientIdError to 400 invalid_client_id', async () => {
      // Well-formed but unbound client id: the bridge's ownership check throws,
      // and `sendBridgeError` maps it like the sibling routes.
      const bridge = fakeBridge({
        enqueueMidTurnImpl: (sid) => {
          throw new InvalidClientIdError(sid, 'rogue');
        },
      });
      const res = await midTurnPost(
        midTurnApp(bridge),
        's-1',
        { message: 'hi' },
        'rogue',
      );
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_client_id');
    });
  });

  describe('DELETE /session/:id/mid-turn-messages/:messageId', () => {
    it('removes the message and forwards client identity', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .delete('/session/s-1/mid-turn-messages/mid-1')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-9');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ removed: true });
      expect(bridge.removeMidTurnCalls).toEqual([
        {
          sessionId: 's-1',
          messageId: 'mid-1',
          context: { clientId: 'client-9' },
        },
      ]);
    });

    it('returns removed:false when the message already left the queue', async () => {
      const bridge = fakeBridge({
        removeMidTurnImpl: () => ({ removed: false }),
      });
      const app = createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .delete('/session/s-1/mid-turn-messages/mid-1')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ removed: false });
    });
  });

  describe('POST /session/:id/mid-turn-messages/send-now', () => {
    it('asks the bridge to deliver the queue now with client identity', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/session/s-1/mid-turn-messages/send-now')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-9')
        .send({});

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ requested: true });
      expect(bridge.sendMidTurnNowCalls).toEqual([
        { sessionId: 's-1', context: { clientId: 'client-9' } },
      ]);
    });

    it('returns requested:false when nothing waits', async () => {
      const bridge = fakeBridge({
        sendMidTurnNowImpl: () => ({ requested: false }),
      });
      const app = createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/session/s-1/mid-turn-messages/send-now')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send({});

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ requested: false });
    });
  });

  describe('POST /session/:id/mid-turn-messages/reorder', () => {
    it.each([
      {},
      { messageId: 'a', targetId: '', position: 'after' },
      { messageId: 'a', targetId: 'a', position: 'before' },
      { messageId: 'a'.repeat(129), targetId: 'b', position: 'after' },
      { messageId: 'a', targetId: 2, position: 'after' },
      { messageId: 'a', targetId: 'b' },
      { messageId: 'a', targetId: 'b', position: 'above' },
    ])('rejects an invalid move %j before mutation', async (body) => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      await request(app)
        .post('/session/s-1/mid-turn-messages/reorder')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .send(body)
        .expect(400);
      expect(bridge.reorderMidTurnMessages).not.toHaveBeenCalled();
    });
  });

  describe('GET /session/:id/mid-turn-messages', () => {
    const queryApp = (bridge: FakeBridge) =>
      createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge },
      );

    it('200 with the reconciliation snapshot and forwards client identity', async () => {
      const bridge = fakeBridge({
        getMidTurnMessagesImpl: () => ({
          messages: [
            {
              messageId: 'mid-1',
              text: 'waiting',
            },
          ],
          settledMessageIds: ['mid-0', 'mid-deleted'],
          promotedMessageIds: ['mid-promoted'],
        }),
      });
      const res = await request(queryApp(bridge))
        .get('/session/s-1/mid-turn-messages')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-9');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        messages: [
          {
            messageId: 'mid-1',
            text: 'waiting',
          },
        ],
        settledMessageIds: ['mid-0', 'mid-deleted'],
        promotedMessageIds: ['mid-promoted'],
      });
      expect(bridge.getMidTurnMessagesCalls).toEqual([
        { sessionId: 's-1', context: { clientId: 'client-9' } },
      ]);
    });

    it('maps a bridge SessionNotFoundError to 404', async () => {
      const bridge = fakeBridge({
        getMidTurnMessagesImpl: (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const res = await request(queryApp(bridge))
        .get('/session/missing/mid-turn-messages')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(res.status).toBe(404);
      expect(res.body.sessionId).toBe('missing');
    });

    it('400 on a malformed X-Qwen-Client-Id (never reaches the bridge)', async () => {
      const bridge = fakeBridge();
      const res = await request(queryApp(bridge))
        .get('/session/s-1/mid-turn-messages')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'bad client id with spaces');
      expect(res.status).toBe(400);
      expect(bridge.getMidTurnMessagesCalls).toEqual([]);
    });

    it('maps a bridge InvalidClientIdError to 400 invalid_client_id', async () => {
      // Well-formed but unbound client id: the bridge's ownership check
      // throws, and `sendBridgeError` maps it like the sibling routes, so a
      // token-holding client bound to another session never reads this
      // session's queue texts or terminal-id rings.
      const bridge = fakeBridge({
        getMidTurnMessagesImpl: (sessionId) => {
          throw new InvalidClientIdError(sessionId, 'rogue');
        },
      });
      const res = await request(queryApp(bridge))
        .get('/session/s-1/mid-turn-messages')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'rogue');
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_client_id');
      expect(bridge.getMidTurnMessagesCalls).toEqual([
        { sessionId: 's-1', context: { clientId: 'rogue' } },
      ]);
    });
  });

  describe('GET /session/:id/pending-prompts', () => {
    const pendingApp = (bridge: FakeBridge) =>
      createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge },
      );

    it('200 with pending prompts list', async () => {
      const bridge = fakeBridge({
        getPendingPromptsImpl: () => [
          {
            promptId: 'p1',
            text: 'running prompt',
            queuedAt: 1000,
            state: 'running',
          },
          {
            promptId: 'p2',
            text: 'waiting prompt',
            queuedAt: 2000,
            state: 'queued',
          },
        ],
      });
      const res = await request(pendingApp(bridge))
        .get('/session/s-1/pending-prompts')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(res.status).toBe(200);
      expect(res.body.pendingPrompts).toHaveLength(2);
      expect(res.body.pendingPrompts[0]?.promptId).toBe('p1');
      expect(res.body.pendingPrompts[1]?.state).toBe('queued');
    });

    it('200 with empty list when no prompts pending', async () => {
      const bridge = fakeBridge();
      const res = await request(pendingApp(bridge))
        .get('/session/s-1/pending-prompts')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(res.status).toBe(200);
      expect(res.body.pendingPrompts).toEqual([]);
    });

    it('404 for unknown session', async () => {
      const bridge = fakeBridge({
        getPendingPromptsImpl: () => {
          throw new SessionNotFoundError('unknown');
        },
      });
      const res = await request(pendingApp(bridge))
        .get('/session/unknown/pending-prompts')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(res.status).toBe(404);
    });

    it('400 when bridge throws InvalidClientIdError', async () => {
      const bridge = fakeBridge({
        getPendingPromptsImpl: () => {
          throw new InvalidClientIdError('s-1', 'rogue');
        },
      });
      const res = await request(pendingApp(bridge))
        .get('/session/s-1/pending-prompts')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'rogue');
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_client_id');
    });
  });

  describe('DELETE /session/:id/pending-prompts/:promptId', () => {
    const removeApp = (bridge: FakeBridge) =>
      createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge },
      );

    it('200 { removed: true } when prompt exists', async () => {
      const bridge = fakeBridge({
        removePendingPromptImpl: () => ({ removed: true }),
      });
      const res = await request(removeApp(bridge))
        .delete('/session/s-1/pending-prompts/p-42')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ removed: true });
    });

    it('200 { removed: false } when promptId not found', async () => {
      const bridge = fakeBridge({
        removePendingPromptImpl: () => ({ removed: false }),
      });
      const res = await request(removeApp(bridge))
        .delete('/session/s-1/pending-prompts/no-such')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ removed: false });
    });

    it('404 for unknown session', async () => {
      const bridge = fakeBridge({
        removePendingPromptImpl: () => {
          throw new SessionNotFoundError('unknown');
        },
      });
      const res = await request(removeApp(bridge))
        .delete('/session/unknown/pending-prompts/p-1')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(res.status).toBe(404);
    });

    it('400 when bridge throws InvalidClientIdError', async () => {
      const bridge = fakeBridge({
        removePendingPromptImpl: () => {
          throw new InvalidClientIdError('s-1', 'rogue');
        },
      });
      const res = await request(removeApp(bridge))
        .delete('/session/s-1/pending-prompts/p-1')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'rogue');
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_client_id');
    });
  });

  describe('caller-supplied promptId', () => {
    const promptId = 'b6d907a6-f0ab-44e0-8f45-86ddfa28ba68';
    const prompt = [{ type: 'text', text: 'hello' }];
    function setup(session: string, bridge = fakeBridge()) {
      const app = createServeApp(baseOpts, undefined, { bridge });
      const post = (fields: Record<string, unknown>) =>
        request(app)
          .post(`/session/${session}/prompt`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ prompt, ...fields });
      return { bridge, post };
    }

    it('uses one ID and the original cursor for concurrent retries', async () => {
      let cursor = 0;
      const { bridge, post } = setup(
        'caller-concurrent',
        fakeBridge({
          getSessionLastEventIdImpl: () => ++cursor,
        }),
      );
      const responses = await Promise.all([
        post({ promptId }),
        post({ promptId, idempotencyKey: promptId }),
      ]);
      expect(responses.map((r) => r.status)).toEqual([202, 202]);
      expect(responses.filter((r) => r.body.deduplicated)).toHaveLength(1);
      expect(responses[0].body.promptId).toBe(promptId);
      expect(responses[1].body).toMatchObject({
        promptId,
        lastEventId: responses[0].body.lastEventId,
        eventEpoch: responses[0].body.eventEpoch,
      });
      expect(bridge.promptCalls).toHaveLength(1);
      expect(bridge.promptCalls[0]?.context?.promptId).toBe(promptId);
      expect(bridge.promptCalls[0]?.req).not.toHaveProperty('promptId');
      await post({
        promptId,
        prompt: [{ type: 'text', text: 'different' }],
      }).expect(409);
      expect(bridge.promptCalls).toHaveLength(1);
    });

    it('rejects malformed IDs and contradictory keys before dispatch', async () => {
      const { bridge, post } = setup('caller-invalid');
      for (const value of [
        null,
        1,
        '',
        'current',
        '../x',
        promptId.toUpperCase(),
        promptId.replace('-44e0-', '-14e0-'),
      ]) {
        const response = await post({ promptId: value }).expect(400);
        expect(response.body.code).toBe('invalid_prompt_id');
      }
      await post({ promptId, idempotencyKey: 'other' }).expect(400);
      expect(bridge.promptCalls).toHaveLength(0);
    });

    it('fails closed on lookup errors and releases the reservation', async () => {
      let fail = true;
      const { bridge, post } = setup(
        'caller-failure',
        fakeBridge({
          getSessionTurnStatusImpl: async () => {
            if (fail) throw new Error('lookup failed');
            return undefined;
          },
        }),
      );
      await post({ promptId }).expect(500);
      expect(bridge.promptCalls).toHaveLength(0);
      fail = false;
      await post({ promptId }).expect(202);
      expect(bridge.promptCalls).toHaveLength(1);
    });

    it('does not alias a legacy key or reuse a persisted turn', async () => {
      const legacy = setup('caller-legacy');
      await legacy.post({ idempotencyKey: promptId }).expect(202);
      await legacy.post({ promptId }).expect(409);
      expect(legacy.bridge.promptCalls).toHaveLength(1);
      const { bridge, post } = setup(
        'caller-history',
        fakeBridge({
          getSessionTurnStatusImpl: async (sessionId) => ({
            sessionId,
            state: 'completed',
            promptId,
            stopReason: 'end_turn',
            resultText: 'done',
            startedAt: 1000,
            endedAt: 2000,
          }),
        }),
      );
      const res = await post({ promptId }).expect(409);
      expect(res.body.code).toBe('prompt_id_conflict');
      expect(bridge.promptCalls).toHaveLength(0);
    });
  });

  describe('GET /session/:id/turns', () => {
    const turnsApp = (bridge: FakeBridge) =>
      createServeApp(
        { ...baseOpts, token: 'secret', workspace: WS_BOUND },
        undefined,
        { bridge },
      );

    it('200 with the current turn status', async () => {
      const bridge = fakeBridge({
        getSessionTurnStatusImpl: async (sessionId) => ({
          sessionId,
          state: 'running',
          promptId: 'p-1',
          promptText: 'doing things',
          queuedAt: 1000,
          startedAt: 1100,
        }),
      });
      const res = await request(turnsApp(bridge))
        .get('/session/s-1/turns/current')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        sessionId: 's-1',
        state: 'running',
        promptId: 'p-1',
      });
      expect(bridge.getSessionTurnStatusCalls).toEqual([{ sessionId: 's-1' }]);
    });

    it('200 with a settled turn status by promptId', async () => {
      const bridge = fakeBridge({
        getSessionTurnStatusImpl: async (sessionId, _context, promptId) => ({
          sessionId,
          state: 'completed',
          promptId: promptId ?? 'p-1',
          stopReason: 'end_turn',
          resultText: 'done',
          startedAt: 1000,
          endedAt: 2000,
        }),
      });
      const res = await request(turnsApp(bridge))
        .get('/session/s-1/turns/p-1')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        sessionId: 's-1',
        state: 'completed',
        promptId: 'p-1',
        stopReason: 'end_turn',
        resultText: 'done',
      });
    });

    it('404 prompt_not_found when the bridge resolves nothing', async () => {
      const bridge = fakeBridge({
        getSessionTurnStatusImpl: async () => undefined,
      });
      const res = await request(turnsApp(bridge))
        .get('/session/s-1/turns/nope')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('prompt_not_found');
      expect(res.body.promptId).toBe('nope');
    });

    it('404 for unknown session', async () => {
      const bridge = fakeBridge({
        getSessionTurnStatusImpl: async () => {
          throw new SessionNotFoundError('unknown');
        },
      });
      const res = await request(turnsApp(bridge))
        .get('/session/unknown/turns/current')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret');
      expect(res.status).toBe(404);
    });

    it('400 when bridge throws InvalidClientIdError', async () => {
      const bridge = fakeBridge({
        getSessionTurnStatusImpl: async () => {
          throw new InvalidClientIdError('s-1', 'rogue');
        },
      });
      const res = await request(turnsApp(bridge))
        .get('/session/s-1/turns/current')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'rogue');
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_client_id');
    });
  });
});

// ===========================================================================
// Issue #4514 T2.9: prompt absolute deadline + SSE writer idle timeout
// ===========================================================================

describe('T2.9 prompt absolute deadline (issue #4514)', () => {
  describe('resolvePromptDeadlineMs', () => {
    it('returns undefined when the server flag is unset', () => {
      // Default off — preserves the legacy "client disconnect is the
      // only auto-cancel" behavior bit-for-bit. A request body
      // `deadlineMs` is ignored without the server opting in (we don't
      // want a client to be able to force a deadline on an operator
      // who hasn't asked for one).
      expect(resolvePromptDeadlineMs(undefined, undefined)).toBeUndefined();
      expect(resolvePromptDeadlineMs(undefined, 1_000)).toBeUndefined();
      expect(resolvePromptDeadlineMs(0, 1_000)).toBeUndefined();
    });

    it('uses the server flag when no request override is present', () => {
      expect(resolvePromptDeadlineMs(5_000, undefined)).toBe(5_000);
    });

    it('caps the request override at the server flag (request can shorten)', () => {
      // Operator is the upper bound: request can lower the deadline
      // but never raise it.
      expect(resolvePromptDeadlineMs(5_000, 1_000)).toBe(1_000);
    });

    it('rejects request overrides that exceed the server flag', () => {
      // The cap is `Math.min`, so an over-bound request never widens
      // the effective deadline. This is the test that locks down the
      // "cannot extend" contract called out in the issue.
      expect(resolvePromptDeadlineMs(5_000, 10_000)).toBe(5_000);
    });

    it('ignores invalid request overrides without dropping the server cap', () => {
      // Malformed request override should be caught at the route layer
      // (returns 400), but defense-in-depth: the resolver still falls
      // back to the server value rather than silently disabling.
      expect(resolvePromptDeadlineMs(5_000, 0)).toBe(5_000);
      expect(resolvePromptDeadlineMs(5_000, -100)).toBe(5_000);
      expect(resolvePromptDeadlineMs(5_000, Number.NaN)).toBe(5_000);
    });
  });

  describe('POST /session/:id/prompt', () => {
    it.each([
      ['negative', -5],
      ['zero', 0],
      ['float', 1.5],
      ['string', 'abc'],
      ['boolean', true],
      ['object', { ms: 500 }],
    ])(
      // Note: `NaN` / `Infinity` aren't reachable here — JSON.stringify
      // converts both to `null`, which the validator correctly treats
      // as "absent" (same as `undefined`). The remaining cases exercise
      // every reachable branch of the typeof / isFinite / isInteger /
      // positive validator.
      'rejects an invalid `deadlineMs` body field (%s) with 400',
      async (_label, value) => {
        // Symmetric with the `prompt` validator: malformed inputs fail
        // loudly so the client doesn't silently lose their deadline
        // request. Each branch of the validator (typeof / isFinite /
        // isInteger / positive) gets covered.
        const bridge = fakeBridge({
          promptImpl: () => {
            throw new Error('bridge must not be touched');
          },
        });
        const app = createServeApp(baseOpts, undefined, { bridge });
        const res = await request(app)
          .post('/session/session-A/prompt')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            prompt: [{ type: 'text', text: 'hi' }],
            deadlineMs: value,
          });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_deadline_ms');
        expect(bridge.promptCalls).toHaveLength(0);
      },
    );

    it('returns cleanly when client disconnects right after admission (wenshao review #3)', async () => {
      // Historic regression from wenshao's CHANGES_REQUESTED on #4530:
      // the route-side deadline rejection used to race `res.writableEnded`
      // and write 500 to an already-ended response →
      // ERR_STREAM_WRITE_AFTER_END. The deadline timer has since moved
      // into the bridge (DAEMON-003), but the socket-destroy-after-202
      // scenario stays as a regression guard: the route MUST handle the
      // disconnect without throwing — assertion is implicit: a thrown
      // uncaughtException would fail the test.
      let promptStarted: (() => void) | undefined;
      const promptStartedPromise = new Promise<void>((r) => {
        promptStarted = r;
      });
      const bridge = fakeBridge({
        promptImpl: (_sid, _req, signal) =>
          new Promise((resolve) => {
            promptStarted!();
            const onAbort = () => resolve({ stopReason: 'cancelled' });
            if (signal?.aborted) onAbort();
            else signal?.addEventListener('abort', onAbort, { once: true });
          }),
      });
      const localHandle = await runQwenServe(
        {
          hostname: '127.0.0.1',
          port: 0,
          mode: 'http-bridge',
          promptDeadlineMs: 50,
        },
        { bridge },
      );
      try {
        const port = (localHandle.server.address() as { port: number }).port;
        const http = await import('node:http');
        const reqBody = JSON.stringify({
          prompt: [{ type: 'text', text: 'slow' }],
        });
        const httpReq = http.request({
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/session/sess-A/prompt',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(reqBody),
          },
        });
        httpReq.on('error', () => {});
        httpReq.write(reqBody);
        httpReq.end();
        await promptStartedPromise;
        // Destroy the client socket so `res.writableEnded` is true by
        // the time the 50ms deadline fires.
        httpReq.destroy();
        // Give the deadline timer time to fire + the route's catch
        // block to handle the race.
        await new Promise((r) => setTimeout(r, 200));
        expect(bridge.promptCalls).toHaveLength(1);
        // The deadline race now lives in the bridge: after admission the
        // route neither arms a timer nor aborts the signal, it only
        // forwards the effective deadline via `context.deadlineMs`.
        expect(bridge.promptCalls[0]?.signal?.aborted).toBe(false);
        expect(bridge.promptCalls[0]?.context?.deadlineMs).toBe(50);
      } finally {
        await localHandle.close();
      }
    });

    it('does not abort an accepted prompt when the response closes', async () => {
      const bridge = fakeBridge({
        promptImpl: () => new Promise<PromptResponse>(() => {}),
      });
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: 'queued' }] });

      expect(res.status).toBe(202);
      expect(bridge.promptCalls).toHaveLength(1);
      expect(bridge.promptCalls[0]?.signal?.aborted).toBe(false);
      await new Promise((r) => setTimeout(r, 20));
      expect(bridge.promptCalls[0]?.signal?.aborted).toBe(false);
    });

    it('forwards the server-side deadline to the bridge via context.deadlineMs', async () => {
      // The bridge owns the deadline race (DAEMON-003): the route only
      // resolves the effective deadline and passes it through the
      // sendPrompt context. With non-blocking prompt the HTTP response
      // is always 202; the deadline outcome (`turn_error` with code
      // `prompt_deadline_exceeded`) is published by the bridge and is
      // covered by bridge.test.ts.
      const bridge = fakeBridge({
        promptImpl: () => new Promise(() => {}),
      });
      const app = createServeApp(
        { ...baseOpts, promptDeadlineMs: 50 },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: 'slow' }] });
      expect(res.status).toBe(202);
      expect(res.body).toHaveProperty('promptId');
      expect(res.body).toHaveProperty('lastEventId');
      expect(bridge.promptCalls).toHaveLength(1);
      expect(bridge.promptCalls[0]?.context?.deadlineMs).toBe(50);
      expect(bridge.promptCalls[0]?.signal?.aborted).toBe(false);
    });

    it('strips route-only deadlineMs before forwarding the prompt body', async () => {
      const bridge = fakeBridge({
        promptImpl: async () => ({ stopReason: 'end_turn' }),
      });
      const app = createServeApp(
        { ...baseOpts, promptDeadlineMs: 5_000 },
        undefined,
        { bridge },
      );
      const prompt = [{ type: 'text', text: 'hi' }];
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt,
          deadlineMs: 1_000,
          _meta: { trace: 'kept' },
          extra: 'kept',
        });
      expect(res.status).toBe(202);
      expect(bridge.promptCalls).toHaveLength(1);
      expect(bridge.promptCalls[0]?.req).not.toHaveProperty('deadlineMs');
      expect(bridge.promptCalls[0]?.req).toMatchObject({
        sessionId: 'session-A',
        prompt,
        _meta: { trace: 'kept' },
        extra: 'kept',
      });
    });

    it('caps a per-prompt `deadlineMs` override at the server flag', async () => {
      // Server flag 50ms, request asks for 5000ms — the effective
      // deadline forwarded to the bridge must be min(server, request).
      const bridge = fakeBridge({
        promptImpl: () => new Promise(() => {}),
      });
      const app = createServeApp(
        { ...baseOpts, promptDeadlineMs: 50 },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: 'slow' }],
          deadlineMs: 5_000,
        });
      expect(res.status).toBe(202);
      expect(bridge.promptCalls).toHaveLength(1);
      expect(bridge.promptCalls[0]?.context?.deadlineMs).toBe(50);
    });

    it('uses the per-prompt override when shorter than the server flag', async () => {
      // Server flag 10s, request 30ms — request wins as the tighter
      // bound; the bridge receives the request value.
      const bridge = fakeBridge({
        promptImpl: () => new Promise(() => {}),
      });
      const app = createServeApp(
        { ...baseOpts, promptDeadlineMs: 10_000 },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          prompt: [{ type: 'text', text: 'slow' }],
          deadlineMs: 30,
        });
      expect(res.status).toBe(202);
      expect(bridge.promptCalls).toHaveLength(1);
      expect(bridge.promptCalls[0]?.context?.deadlineMs).toBe(30);
    });

    it('never aborts the bridge signal from a route-side timer (deadline owned by the bridge)', async () => {
      // Regression guard for the DAEMON-003 timer migration: even well
      // past the configured deadline the route must NOT abort the
      // signal — deadline enforcement (terminal publication, FIFO
      // release, best-effort agent cancel) is the bridge's job.
      const bridge = fakeBridge({
        promptImpl: () => new Promise(() => {}),
      });
      const app = createServeApp(
        { ...baseOpts, promptDeadlineMs: 50 },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: 'slow' }] });
      expect(res.status).toBe(202);
      await new Promise((r) => setTimeout(r, 200));
      expect(bridge.promptCalls[0]?.signal?.aborted).toBe(false);
      expect(bridge.promptCalls[0]?.context?.deadlineMs).toBe(50);
    });

    it('returns 202 without deadline when the flag is unset', async () => {
      const bridge = fakeBridge({
        promptImpl: async () => ({ stopReason: 'end_turn' }),
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: 'hi' }] });
      expect(res.status).toBe(202);
      expect(res.body).toHaveProperty('promptId');
      expect(res.body).toHaveProperty('lastEventId');
      expect(bridge.promptCalls).toHaveLength(1);
      expect(bridge.promptCalls[0]?.context?.deadlineMs).toBeUndefined();
    });

    it('forwards the deadline even when the prompt resolves promptly', async () => {
      // 5s deadline + immediate resolve: the route passes the deadline
      // through unconditionally; the bridge clears its own timer when
      // the prompt settles (covered by bridge.test.ts).
      const bridge = fakeBridge({
        promptImpl: async () => ({ stopReason: 'end_turn' }),
      });
      const app = createServeApp(
        { ...baseOpts, promptDeadlineMs: 5_000 },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session/session-A/prompt')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ prompt: [{ type: 'text', text: 'hi' }] });
      expect(res.status).toBe(202);
      expect(res.body).toHaveProperty('promptId');
      // Give enough time for a stray route-side timer to fire if one
      // still existed.
      await new Promise((r) => setTimeout(r, 100));
      expect(bridge.promptCalls[0]?.signal?.aborted).toBe(false);
      expect(bridge.promptCalls[0]?.context?.deadlineMs).toBe(5_000);
    });

    it('keeps re-exporting PromptDeadlineExceededError after the bridge migration', () => {
      // The class definition moved into acp-bridge (DAEMON-003); the
      // server module must keep exporting it so SDK consumers and
      // `instanceof` checks across the package boundary stay intact.
      const err = new PromptDeadlineExceededError(75);
      expect(err).toBeInstanceOf(Error);
      expect(err.name).toBe('PromptDeadlineExceededError');
      expect(err.deadlineMs).toBe(75);
    });
  });

  describe('GET /capabilities', () => {
    it('omits `prompt_absolute_deadline` by default', async () => {
      const app = createServeApp(baseOpts);
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.features).not.toContain('prompt_absolute_deadline');
    });

    it('advertises `prompt_absolute_deadline` when the flag is set', async () => {
      const app = createServeApp({ ...baseOpts, promptDeadlineMs: 5_000 });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.features).toContain('prompt_absolute_deadline');
    });

    it('omits `writer_idle_timeout` by default', async () => {
      const app = createServeApp(baseOpts);
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.features).not.toContain('writer_idle_timeout');
    });

    it('advertises `writer_idle_timeout` when the flag is set', async () => {
      const app = createServeApp({
        ...baseOpts,
        writerIdleTimeoutMs: 60_000,
      });
      const res = await request(app)
        .get('/capabilities')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body.features).toContain('writer_idle_timeout');
    });
  });
});

describe('T2.9 SSE writer idle timeout (issue #4514)', () => {
  let handle: RunHandle | undefined;
  afterEach(async () => {
    if (handle) {
      await handle.close();
      handle = undefined;
    }
  });

  it('evicts a writer stalled on drain with a terminal client_evicted frame', async () => {
    // The consumer stopped reading: force `res.write` to return false on
    // the first event frame and swallow the chunk so no natural `drain`
    // can ever fire. The unresolved-stall stamp set in the backpressure
    // branch must trip the reaper after the budget. Expected terminal
    // frame: `client_evicted` with `reason: 'writer_idle_timeout'`.
    const http = await import('node:http');
    type WriteCallback = (error?: Error | null) => void;
    const originalWrite = http.ServerResponse.prototype.write as unknown as (
      this: ServerResponse,
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | WriteCallback,
      cb?: WriteCallback,
    ) => boolean;
    const writeSpy = vi.spyOn(http.ServerResponse.prototype, 'write');
    let forcedStall = false;
    writeSpy.mockImplementation(function (
      this: ServerResponse,
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | WriteCallback,
      cb?: WriteCallback,
    ): boolean {
      const text = typeof chunk === 'string' ? chunk : chunk.toString();
      if (!forcedStall && text.includes('event: session_update')) {
        // Swallow the frame AND report backpressure: the kernel buffer
        // stays empty, so the reader below cannot provoke a natural
        // `drain` — the stall is permanent, exactly like a frozen peer.
        forcedStall = true;
        return false;
      }
      return typeof encodingOrCb === 'function'
        ? originalWrite.call(this, chunk, encodingOrCb)
        : originalWrite.call(this, chunk, encodingOrCb, cb);
    });
    try {
      const bridge = fakeBridge({
        async *subscribeImpl(_sessionId, _opts) {
          yield { id: 1, v: 1, type: 'session_update', data: { tick: 1 } };
          await new Promise(() => {});
        },
      });
      handle = await runQwenServe(
        {
          hostname: '127.0.0.1',
          port: 0,
          mode: 'http-bridge',
          writerIdleTimeoutMs: 200,
        },
        { bridge },
      );
      const port = (handle.server.address() as { port: number }).port;

      const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
      expect(res.status).toBe(200);

      // Read until we see the eviction frame OR the stream closes. The
      // 1500ms budget is well below the 15s heartbeat so a regression
      // that disables the idle timer would still fail loudly here.
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let evictedData: unknown;
      const deadline = Date.now() + 1_500;
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (!raw || raw.startsWith(':') || raw.startsWith('retry:')) continue;
          // Parse the frame; look for event: client_evicted.
          let eventName = '';
          let dataLine = '';
          for (const line of raw.split('\n')) {
            if (line.startsWith('event: ')) eventName = line.slice(7);
            else if (line.startsWith('data: ')) dataLine = line.slice(6);
          }
          if (eventName === 'client_evicted') {
            evictedData = JSON.parse(dataLine);
            break;
          }
        }
        if (evictedData !== undefined) break;
      }
      await reader.cancel().catch(() => undefined);

      // Pin the precondition: the eviction must come from a REAL
      // backpressure stall, not from the healthy-idle path.
      expect(forcedStall).toBe(true);
      expect(evictedData).toBeDefined();
      expect(evictedData).toMatchObject({
        v: 1,
        type: 'client_evicted',
        data: {
          reason: 'writer_idle_timeout',
          errorKind: 'writer_idle_timeout',
          timeoutMs: 200,
        },
      });
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('RSTs the socket and frees the slot when the eviction frame write throws', async () => {
    // When the terminal frame cannot be queued at all (write THROWS —
    // e.g. the socket already errored), the eviction must RST the socket
    // via resetAndDestroy() so the slot is freed; a graceful end would
    // queue a FIN a stalled peer never ACKs (FIN-WAIT-1 linger). The
    // buffered-frame case (write returns false) is covered by the
    // paused-resume regression below.
    const net = await import('node:net');
    // The shared fixture's 'throw' mode is this test's stall model: the
    // terminal frame's write throws EPIPE, driving the immediate-RST
    // branch. Keep evicted: 'throw' — the resetSpy pin below depends on
    // the throw, not the helper's default 'pass' (review R1-1).
    const { writeSpy, isStalled } = spyOnForcedSseStall({
      stallMarker: 'event: session_update',
      evicted: 'throw',
    });
    const resetSpy = vi.spyOn(net.Socket.prototype, 'resetAndDestroy');
    try {
      const beforeActive = getActiveSseCount();
      const bridge = fakeBridge({
        async *subscribeImpl(_sessionId, _opts) {
          yield { id: 1, v: 1, type: 'session_update', data: { tick: 1 } };
          await new Promise(() => {});
        },
      });
      handle = await runQwenServe(
        {
          hostname: '127.0.0.1',
          port: 0,
          mode: 'http-bridge',
          writerIdleTimeoutMs: 200,
        },
        { bridge },
      );
      const port = (handle.server.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
      expect(res.status).toBe(200);
      expect(getActiveSseCount()).toBe(beforeActive + 1);

      // Past the 200ms budget + the 250ms polling floor.
      await new Promise((r) => setTimeout(r, 800));

      expect(isStalled()).toBe(true);
      expect(resetSpy).toHaveBeenCalled();
      expect(getActiveSseCount()).toBe(beforeActive);
      await res.body!.cancel().catch(() => undefined);
    } finally {
      writeSpy.mockRestore();
      resetSpy.mockRestore();
    }
  });

  it('does NOT evict a healthy idle stream even with a small explicit budget', async () => {
    // Discriminating pin for the stall-based semantics: the reaper keys
    // on an unresolved `drain` stall, NOT on the last successful flush.
    // A healthy idle stream (event delivered, heartbeats flushing) must
    // survive a 200ms budget — the pre-fix "no successful write for n ms"
    // semantics evicted it here, which is exactly the footgun that made
    // operators leave the flag off and let stalled writers accumulate.
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, _opts) {
        yield { id: 1, v: 1, type: 'session_update', data: { ok: true } };
        await new Promise(() => {});
      },
    });
    handle = await runQwenServe(
      {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        writerIdleTimeoutMs: 200,
      },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;

    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    expect(res.status).toBe(200);
    const { sawMarker, text } = await readSseUntilMarker(
      res.body!,
      ['event: client_evicted'],
      700,
    );
    // A complete frame, not a substring: a writer that drops the \n\n
    // terminator (EventSource dispatches nothing) or hides the event name
    // in a comment/data payload must red this pin (review R1-2).
    expect(text).toMatch(/event: session_update\ndata: [^\n]*\n\n/);
    expect(sawMarker).toBe(false);
  });

  it('does not evict a healthy stream when the flag is unset (default reaper targets stalls only)', async () => {
    // With the default-on reaper (60s stall budget), a healthy stream
    // must be unaffected: we open a stream, read a real event, then wait
    // ~600ms — no client_evicted frame may appear in that window.
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, _opts) {
        yield { id: 1, v: 1, type: 'session_update', data: { ok: true } };
        await new Promise(() => {});
      },
    });
    handle = await runQwenServe(
      { hostname: '127.0.0.1', port: 0, mode: 'http-bridge' },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;

    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    expect(res.status).toBe(200);
    const { sawMarker, text } = await readSseUntilMarker(
      res.body!,
      ['event: client_evicted'],
      600,
    );
    // Frame-aware pin, same contract as the explicit-budget case above
    // (review R1-2).
    expect(text).toMatch(/event: session_update\ndata: [^\n]*\n\n/);
    expect(sawMarker).toBe(false);
  });

  it('does NOT evict while real writes keep flushing without backpressure (#4514 T2.9 wenshao review)', async () => {
    // wenshao flagged that the "fires when stalled" + "doesn't fire
    // when unset" tests don't cover an ACTIVE stream. With a 300ms
    // stall budget and an event every 100ms, every write flushes
    // synchronously (no unresolved drain stall), so the reaper must
    // keep deferring — the connection stays alive even past several
    // budget cycles.
    const bridge = fakeBridge({
      async *subscribeImpl(_sessionId, _opts) {
        // Yield 5 events at ~100ms intervals — well below the 300ms
        // idle budget — then park forever. We expect no eviction in
        // the read window.
        for (let i = 1; i <= 5; i++) {
          await new Promise<void>((r) => setTimeout(r, 100));
          yield {
            id: i,
            v: 1,
            type: 'session_update',
            data: { tick: i },
          };
        }
        await new Promise(() => {});
      },
    });
    handle = await runQwenServe(
      {
        hostname: '127.0.0.1',
        port: 0,
        mode: 'http-bridge',
        writerIdleTimeoutMs: 300,
      },
      { bridge },
    );
    const port = (handle.server.address() as { port: number }).port;
    const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
    expect(res.status).toBe(200);

    // Read for ~700ms — several 300ms budget cycles. Every per-100ms
    // event write flushes synchronously, so no unresolved drain stall
    // ever exists and the reaper must not fire.
    const { sawMarker, text } = await readSseUntilMarker(
      res.body!,
      ['event: client_evicted'],
      700,
    );
    const sessionUpdates = (text.match(/(^|\n)event: session_update\n/g) ?? [])
      .length;
    expect(sessionUpdates).toBeGreaterThanOrEqual(3);
    expect(sawMarker).toBe(false);
  });

  it('does NOT evict when a back-pressured write drains within the idle budget', async () => {
    const http = await import('node:http');
    type WriteCallback = (error?: Error | null) => void;
    const originalWrite = http.ServerResponse.prototype.write as unknown as (
      this: ServerResponse,
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | WriteCallback,
      cb?: WriteCallback,
    ) => boolean;
    const writeSpy = vi.spyOn(http.ServerResponse.prototype, 'write');
    let forcedBackpressure = false;
    writeSpy.mockImplementation(function (
      this: ServerResponse,
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | WriteCallback,
      cb?: WriteCallback,
    ): boolean {
      const wrote =
        typeof encodingOrCb === 'function'
          ? originalWrite.call(this, chunk, encodingOrCb)
          : originalWrite.call(this, chunk, encodingOrCb, cb);
      const text = typeof chunk === 'string' ? chunk : chunk.toString();
      if (!forcedBackpressure && text.includes('event: session_update')) {
        forcedBackpressure = true;
        setTimeout(() => this.emit('drain'), 150);
        return false;
      }
      return wrote;
    });

    try {
      const bridge = fakeBridge({
        async *subscribeImpl(_sessionId, _opts) {
          yield {
            id: 1,
            v: 1,
            type: 'session_update',
            data: { tick: 1 },
          };
          await new Promise(() => {});
        },
      });
      handle = await runQwenServe(
        {
          hostname: '127.0.0.1',
          port: 0,
          mode: 'http-bridge',
          writerIdleTimeoutMs: 200,
        },
        { bridge },
      );
      const port = (handle.server.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/session/sess-A/events`);
      expect(res.status).toBe(200);

      const { sawMarker, text } = await readSseUntilMarker(
        res.body!,
        ['event: client_evicted'],
        350,
      );
      expect(forcedBackpressure).toBe(true);
      // Frame-complete, like its two siblings: this is the only one of the
      // three written through a real socket under backpressure, so a
      // dropped terminator must red it too (PR #17663 review R2-2).
      expect(text).toMatch(/event: session_update\ndata: [^\n]*\n\n/);
      expect(sawMarker).toBe(false);
    } finally {
      writeSpy.mockRestore();
    }
  });
});
