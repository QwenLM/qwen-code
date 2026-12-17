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
  type FakeBridge,
} from './__tests__/server-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { SessionAttachmentStore } from '@qwen-code/acp-bridge/sessionAttachments';
import {
  InvalidClientIdError,
  SessionNotFoundError,
} from './acp-session-bridge.js';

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
