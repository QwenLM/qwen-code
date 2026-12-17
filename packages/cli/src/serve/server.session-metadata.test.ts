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
  makeWorkspaceRuntimeForTest,
  baseOpts,
  nonTrustedEmbedOpts,
  WS_BOUND,
  WS_DIFFERENT,
  type FakeBridge,
} from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import {
  SessionService,
  Storage,
  readSessionPrs,
  upsertSessionPr,
} from '@qwen-code/qwen-code-core';
import {
  InvalidSessionMetadataError,
  SessionNotFoundError,
} from './acp-session-bridge.js';
import { type ServeOptions } from './types.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceGenerationGuard,
} from './workspace-registry.js';

describe('createServeApp', () => {
  describe('PATCH /session/:id/metadata', () => {
    const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
    const auth = (req: request.Test): request.Test =>
      req
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');
    const createWorkspaceMetadataApp = (
      secondaryBridge: FakeBridge,
      options: {
        trusted?: boolean;
        sessionRuntimeBaseDir?: string;
        primaryBridge?: FakeBridge;
        generationGuard?: WorkspaceGenerationGuard;
      } = {},
    ) => {
      const primaryBridge = options.primaryBridge ?? fakeBridge();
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
          ...(options.trusted !== undefined
            ? { trusted: options.trusted }
            : {}),
          ...(options.sessionRuntimeBaseDir !== undefined
            ? { sessionRuntimeBaseDir: options.sessionRuntimeBaseDir }
            : {}),
          ...(options.generationGuard
            ? { generationGuard: options.generationGuard }
            : {}),
        }),
      ]);
      return {
        app: createServeApp(tokenOpts, undefined, {
          workspaceRegistry: registry,
        }),
        primaryBridge,
        registry,
      };
    };

    it('200 on successful metadata update', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).patch(
          '/session/550e8400-e29b-41d4-a716-446655440321/metadata',
        ),
      ).send({ displayName: 'My Session' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        sessionId: '550e8400-e29b-41d4-a716-446655440321',
        displayName: 'My Session',
      });
      expect(bridge.updateMetadataCalls).toHaveLength(1);
      expect(bridge.updateMetadataCalls[0]?.sessionId).toBe(
        '550e8400-e29b-41d4-a716-446655440321',
      );
      expect(bridge.updateMetadataCalls[0]?.metadata).toEqual({
        displayName: 'My Session',
      });
    });

    it('routes an initial title through the conditional metadata update', async () => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440321';
      const initializeSessionTitle = vi.fn(() => ({ displayName: 'Manual' }));
      const bridge = Object.assign(fakeBridge(), { initializeSessionTitle });
      const app = createServeApp(tokenOpts, undefined, { bridge });

      const res = await auth(
        request(app).patch(`/session/${sessionId}/metadata`),
      )
        .set('X-Qwen-Client-Id', 'web-client')
        .send({ initialDisplayName: 'First prompt' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ sessionId, displayName: 'Manual' });
      expect(initializeSessionTitle).toHaveBeenCalledExactlyOnceWith(
        sessionId,
        'First prompt',
        { clientId: 'web-client' },
      );
      expect(bridge.updateMetadataCalls).toHaveLength(0);
    });

    it('fails closed before updating metadata in a non-trusted embed', async () => {
      const bridge = fakeBridge();
      const noTokenApp = createServeApp(nonTrustedEmbedOpts, undefined, {
        bridge,
      });

      const noToken = await request(noTokenApp)
        .patch('/session/550e8400-e29b-41d4-a716-446655440321/metadata')
        .set('Host', `0.0.0.0:${baseOpts.port}`)
        .send({ displayName: 'blocked' });
      expect(noToken.status).toBe(401);
      expect(noToken.body.code).toBe('token_required');
      expect(bridge.updateMetadataCalls).toHaveLength(0);

      const app = createServeApp(tokenOpts, undefined, { bridge });
      const authed = await auth(
        request(app).patch(
          '/session/550e8400-e29b-41d4-a716-446655440321/metadata',
        ),
      ).send({ displayName: 'allowed' });
      expect(authed.status).toBe(200);
      expect(bridge.updateMetadataCalls).toHaveLength(1);
      expect(bridge.updateMetadataCalls[0]?.metadata).toEqual({
        displayName: 'allowed',
      });
    });

    it('passes client identity context', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).patch(
          '/session/550e8400-e29b-41d4-a716-446655440321/metadata',
        ),
      )
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ displayName: 'test' });
      expect(res.status).toBe(200);
      expect(bridge.updateMetadataCalls[0]?.context).toEqual({
        clientId: 'client-1',
      });
    });

    it('400 when displayName is not a string', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).patch(
          '/session/550e8400-e29b-41d4-a716-446655440321/metadata',
        ),
      ).send({ displayName: 123 });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_metadata');
      expect(res.body.field).toBe('displayName');
    });

    it('200 on pr-only update and echoes the pr binding', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, {
        bridge,
        boundWorkspace: WS_BOUND,
      });
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(
        '550e8400-e29b-41d4-a716-446655440321',
        'active',
      );
      await fsp.rm(sidecarPath, { force: true });
      const pr = { number: 9517, url: 'https://github.com/o/r/pull/9517' };
      const res = await auth(
        request(app).patch(
          '/session/550e8400-e29b-41d4-a716-446655440321/metadata',
        ),
      ).send({ pr });
      expect(res.status).toBe(200);
      expect(res.body.sessionId).toBe('550e8400-e29b-41d4-a716-446655440321');
      expect(res.body.prs).toEqual([{ ...pr, source: 'create' }]);
      expect(bridge.updateMetadataCalls).toHaveLength(1);
      expect(bridge.updateMetadataCalls[0]?.metadata).toEqual({
        displayName: undefined,
        pr,
      });
      // The echoed list reflects the sidecar actually written to disk.
      expect(
        (await readSessionPrs(sidecarPath))?.map(({ number, url }) => ({
          number,
          url,
        })),
      ).toEqual([pr]);
      await fsp.rm(sidecarPath, { force: true });
    });

    it('persists, preserves, and clears the binding role', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, {
        bridge,
        boundWorkspace: WS_BOUND,
      });
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(
        '550e8400-e29b-41d4-a716-446655440321',
        'active',
      );
      await fsp.rm(sidecarPath, { force: true });
      const pr = { number: 9517, url: 'https://github.com/o/r/pull/9517' };
      try {
        const set = await auth(
          request(app).patch(
            '/session/550e8400-e29b-41d4-a716-446655440321/metadata',
          ),
        ).send({ pr: { ...pr, role: 'fix' } });
        expect(set.status).toBe(200);
        expect(set.body.prs).toEqual([
          { ...pr, role: 'fix', source: 'create' },
        ]);
        expect((await readSessionPrs(sidecarPath))?.[0]?.role).toBe('fix');

        // An omitted role preserves the known one (a state refresh or
        // rename must not silently untype the binding).
        const preserve = await auth(
          request(app).patch(
            '/session/550e8400-e29b-41d4-a716-446655440321/metadata',
          ),
        ).send({ pr: { ...pr, state: 'open' } });
        expect(preserve.status).toBe(200);
        expect(preserve.body.prs).toEqual([
          { ...pr, state: 'open', role: 'fix', source: 'create' },
        ]);

        // null is the explicit clear; the bridge never sees the null (the
        // sidecar owns the clear, the live list reconciles from disk).
        const clear = await auth(
          request(app).patch(
            '/session/550e8400-e29b-41d4-a716-446655440321/metadata',
          ),
        ).send({ pr: { ...pr, role: null } });
        expect(clear.status).toBe(200);
        expect(clear.body.prs).toEqual([
          { ...pr, state: 'open', source: 'create' },
        ]);
        expect((await readSessionPrs(sidecarPath))?.[0]?.role).toBeUndefined();
        for (const call of bridge.updateMetadataCalls) {
          expect(
            (call.metadata as { pr?: { role?: unknown } }).pr?.role,
          ).not.toBeNull();
        }
      } finally {
        await fsp.rm(sidecarPath, { force: true });
      }
    });

    it('400 on an unknown binding role', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, {
        bridge,
        boundWorkspace: WS_BOUND,
      });
      const res = await auth(
        request(app).patch(
          '/session/550e8400-e29b-41d4-a716-446655440321/metadata',
        ),
      ).send({
        pr: {
          number: 9517,
          url: 'https://github.com/o/r/pull/9517',
          role: 'triage',
        },
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_metadata');
      expect(res.body.field).toBe('pr');
      expect(bridge.updateMetadataCalls).toHaveLength(0);
    });

    it('echoes the sidecar list, not the bridge echo, when they disagree on the primary route', async () => {
      // Without the persisted-readback overwrite the primary route would
      // echo the bridge's live list; without the sidecar hydration before
      // the bridge call the published event would drop persisted history.
      const bridge = fakeBridge({
        updateMetadataImpl: (_sid, m) => ({
          displayName: m.displayName,
          ...(m.pr
            ? {
                prs: [
                  {
                    number: 9001,
                    url: 'https://github.com/o/r/pull/9001',
                  },
                ],
              }
            : {}),
        }),
      });
      const app = createServeApp(tokenOpts, undefined, {
        bridge,
        boundWorkspace: WS_BOUND,
      });
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(
        '550e8400-e29b-41d4-a716-446655440321',
        'active',
      );
      await fsp.rm(sidecarPath, { force: true });
      await upsertSessionPr(sidecarPath, {
        number: 9000,
        url: 'https://github.com/o/r/pull/9000',
      });
      try {
        const res = await auth(
          request(app).patch(
            '/session/550e8400-e29b-41d4-a716-446655440321/metadata',
          ),
        ).send({
          pr: { number: 9002, url: 'https://github.com/o/r/pull/9002' },
        });
        expect(res.status).toBe(200);
        expect(res.body.prs.map((p: { number: number }) => p.number)).toEqual([
          9000, 9002,
        ]);
        expect(
          bridge.seedSessionPrsCalls.map((call) =>
            call.prs.map((p) => p.number),
          ),
        ).toEqual([[9000]]);
        // After the upsert the route reconciles the live entry to the
        // authoritative persisted list, or the bridge's positional cap
        // diverges from the sidecar's authority cap past the list limit.
        expect(
          bridge.setSessionPrsCalls.map((call) =>
            call.prs.map((p) => p.number),
          ),
        ).toEqual([[9000, 9002]]);
      } finally {
        await fsp.rm(sidecarPath, { force: true });
      }
    });

    it('400 invalid_metadata for a malformed pr', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).patch(
          '/session/550e8400-e29b-41d4-a716-446655440321/metadata',
        ),
      ).send({ pr: { number: 'x', url: 'https://github.com/o/r/pull/1' } });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_metadata');
      expect(res.body.field).toBe('pr');
      const nonHttp = await auth(
        request(app).patch(
          '/session/550e8400-e29b-41d4-a716-446655440321/metadata',
        ),
      ).send({ pr: { number: 1, url: 'javascript:alert(1)' } });
      expect(nonHttp.status).toBe(400);
      expect(nonHttp.body.code).toBe('invalid_metadata');
      expect(nonHttp.body.field).toBe('pr');
      expect(bridge.updateMetadataCalls).toHaveLength(0);
    });

    it('400 invalid_metadata when the pr state is not open/merged/closed', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });
      for (const state of ['draft', 'MERGED', '']) {
        const res = await auth(
          request(app).patch(
            '/session/550e8400-e29b-41d4-a716-446655440321/metadata',
          ),
        ).send({
          pr: { number: 1, url: 'https://github.com/o/r/pull/1', state },
        });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_metadata');
        expect(res.body.field).toBe('pr');
        expect(res.body.error).toContain('state');
      }
      expect(bridge.updateMetadataCalls).toHaveLength(0);
    });

    it('400 invalid_metadata when the pr url exceeds the length cap', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, {
        bridge,
        boundWorkspace: WS_BOUND,
      });
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(
        '550e8400-e29b-41d4-a716-446655440321',
        'active',
      );
      await fsp.rm(sidecarPath, { force: true });
      const res = await auth(
        request(app).patch(
          '/session/550e8400-e29b-41d4-a716-446655440321/metadata',
        ),
      ).send({
        pr: {
          number: 9517,
          url: `https://github.com/o/r/pull/${'a'.repeat(2048)}`,
        },
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_metadata');
      expect(res.body.field).toBe('pr');
      expect(bridge.updateMetadataCalls).toHaveLength(0);
      expect(await readSessionPrs(sidecarPath)).toBeNull();
    });

    it('does not persist the pr sidecar when the bridge rejects a combined request', async () => {
      const bridge = fakeBridge({
        updateMetadataImpl: () => {
          throw new InvalidSessionMetadataError(
            'displayName',
            'must not contain control characters',
          );
        },
      });
      const app = createServeApp(tokenOpts, undefined, {
        bridge,
        boundWorkspace: WS_BOUND,
      });
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(
        '550e8400-e29b-41d4-a716-446655440321',
        'active',
      );
      await fsp.rm(sidecarPath, { force: true });
      const res = await auth(
        request(app).patch(
          '/session/550e8400-e29b-41d4-a716-446655440321/metadata',
        ),
      ).send({
        displayName: 'bad\u0001name',
        pr: { number: 9517, url: 'https://github.com/o/r/pull/9517' },
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_metadata');
      // A rejected request must not leave a durable binding behind.
      expect(await readSessionPrs(sidecarPath)).toBeNull();
    });

    it('does not persist the pr sidecar for a session the bridge does not know', async () => {
      const bridge = fakeBridge({
        updateMetadataImpl: (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createServeApp(tokenOpts, undefined, {
        bridge,
        boundWorkspace: WS_BOUND,
      });
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(
        '550e8400-e29b-41d4-a716-446655440999',
        'active',
      );
      await fsp.rm(sidecarPath, { force: true });
      const res = await auth(
        request(app).patch(
          '/session/550e8400-e29b-41d4-a716-446655440999/metadata',
        ),
      ).send({ pr: { number: 9517, url: 'https://github.com/o/r/pull/9517' } });
      expect(res.status).toBe(404);
      expect(await readSessionPrs(sidecarPath)).toBeNull();
    });

    it('400 invalid_session_id and no escaped write for a traversal session id', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, {
        bridge,
        boundWorkspace: WS_BOUND,
      });
      const service = new SessionService(WS_BOUND);
      const escapedPath = service.getPrSessionPathForArchiveState(
        '../../pwn',
        'active',
      );
      await fsp.rm(escapedPath, { force: true });
      const res = await auth(
        request(app).patch('/session/..%2F..%2Fpwn/metadata'),
      ).send({ pr: { number: 1, url: 'https://evil.example/x' } });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_session_id');
      expect(bridge.updateMetadataCalls).toHaveLength(0);
      await expect(fsp.access(escapedPath)).rejects.toThrow();
    });

    it('400 invalid_session_id for a traversal id on a multi-workspace registry', async () => {
      // The gate sits before runtime resolution, so the answer is 400 even
      // when the registry has two entries (runtime resolution would
      // otherwise 404 the unknown id first, making the error contract
      // configuration-dependent).
      const secondaryBridge = fakeBridge();
      const { app } = createWorkspaceMetadataApp(secondaryBridge);
      const res = await auth(
        request(app).patch('/session/..%2F..%2Fpwn/metadata'),
      ).send({ pr: { number: 1, url: 'https://evil.example/x' } });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_session_id');
      expect(secondaryBridge.updateMetadataCalls).toHaveLength(0);
    });

    it('200 on pr-only update on the workspace route', async () => {
      const secondaryBridge = fakeBridge();
      const { app } = createWorkspaceMetadataApp(secondaryBridge);
      const pr = { number: 9517, url: 'https://github.com/o/r/pull/9517' };
      const service = new SessionService(WS_DIFFERENT);
      await fsp.rm(
        service.getPrSessionPathForArchiveState(
          '550e8400-e29b-41d4-a716-446655440321',
          'active',
        ),
        {
          force: true,
        },
      );
      const res = await auth(
        request(app).patch(
          '/workspaces/ws-secondary/session/550e8400-e29b-41d4-a716-446655440321/metadata',
        ),
      ).send({ pr });
      expect(res.status).toBe(200);
      expect(res.body.prs).toEqual([{ ...pr, source: 'create' }]);
      expect(secondaryBridge.updateMetadataCalls).toEqual([
        {
          sessionId: '550e8400-e29b-41d4-a716-446655440321',
          metadata: { displayName: undefined, pr },
          context: undefined,
        },
      ]);
      const sidecar = await readSessionPrs(
        service.getPrSessionPathForArchiveState(
          '550e8400-e29b-41d4-a716-446655440321',
          'active',
        ),
      );
      expect(sidecar?.map((p) => p.number)).toEqual([9517]);
    });

    it('accumulates multiple pr bindings on the workspace route', async () => {
      const secondaryBridge = fakeBridge();
      const { app } = createWorkspaceMetadataApp(secondaryBridge);
      const service = new SessionService(WS_DIFFERENT);
      await fsp.rm(
        service.getPrSessionPathForArchiveState(
          '550e8400-e29b-41d4-a716-446655440321',
          'active',
        ),
        {
          force: true,
        },
      );
      for (const number of [9600, 9601]) {
        const res = await auth(
          request(app).patch(
            '/workspaces/ws-secondary/session/550e8400-e29b-41d4-a716-446655440321/metadata',
          ),
        ).send({
          pr: { number, url: `https://github.com/o/r/pull/${number}` },
        });
        expect(res.status).toBe(200);
      }
      const last = await auth(
        request(app).patch(
          '/workspaces/ws-secondary/session/550e8400-e29b-41d4-a716-446655440321/metadata',
        ),
      ).send({ pr: { number: 9602, url: 'https://github.com/o/r/pull/9602' } });
      // The sidecar persists the full history, so the response echoes every
      // binding in binding order.
      expect(last.body.prs.map((p: { number: number }) => p.number)).toEqual([
        9600, 9601, 9602,
      ]);
    });

    it('echoes the sidecar list, not the bridge echo, when they disagree', async () => {
      const secondaryBridge = fakeBridge({
        updateMetadataImpl: (_sid, m) => ({
          displayName: m.displayName,
          ...(m.pr
            ? {
                prs: [
                  {
                    number: 9001,
                    url: 'https://github.com/o/r/pull/9001',
                  },
                ],
              }
            : {}),
        }),
      });
      const { app } = createWorkspaceMetadataApp(secondaryBridge);
      const service = new SessionService(WS_DIFFERENT);
      const sidecarPath = service.getPrSessionPathForArchiveState(
        '550e8400-e29b-41d4-a716-446655440321',
        'active',
      );
      await fsp.rm(sidecarPath, { force: true });
      await upsertSessionPr(sidecarPath, {
        number: 9000,
        url: 'https://github.com/o/r/pull/9000',
      });
      const res = await auth(
        request(app).patch(
          '/workspaces/ws-secondary/session/550e8400-e29b-41d4-a716-446655440321/metadata',
        ),
      ).send({ pr: { number: 9002, url: 'https://github.com/o/r/pull/9002' } });
      expect(res.status).toBe(200);
      // The bridge (this-daemon memory) only knows 9001; the sidecar is the
      // complete history and wins the echo.
      expect(res.body.prs.map((p: { number: number }) => p.number)).toEqual([
        9000, 9002,
      ]);
      // The route re-hydrates the bridge entry from the sidecar BEFORE the
      // mutation, so the session_metadata_updated event the bridge publishes
      // carries the full history too, not just this daemon lifetime's share.
      expect(
        secondaryBridge.seedSessionPrsCalls.map((call) =>
          call.prs.map((p) => p.number),
        ),
      ).toEqual([[9000]]);
      // …and reconciles the live entry to the persisted list AFTER the
      // upsert (see the primary metadata route).
      expect(
        secondaryBridge.setSessionPrsCalls.map((call) =>
          call.prs.map((p) => p.number),
        ),
      ).toEqual([[9000, 9002]]);
    });

    it('binds an archived session at the archived sidecar without orphaning an active one', async () => {
      const secondaryBridge = fakeBridge({
        updateMetadataImpl: (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const { app } = createWorkspaceMetadataApp(secondaryBridge);
      const service = new SessionService(WS_DIFFERENT);
      const activeSidecar = service.getPrSessionPathForArchiveState(
        '550e8400-e29b-41d4-a716-446655440321',
        'active',
      );
      const archivedSidecar = service.getPrSessionPathForArchiveState(
        '550e8400-e29b-41d4-a716-446655440321',
        'archived',
      );
      await fsp.rm(activeSidecar, { force: true });
      await fsp.rm(archivedSidecar, { force: true });
      const locationSpy = vi
        .spyOn(SessionService.prototype, 'getSessionLocation')
        .mockResolvedValue('archived');
      try {
        const pr = { number: 9517, url: 'https://github.com/o/r/pull/9517' };
        const res = await auth(
          request(app).patch(
            '/workspaces/ws-secondary/session/550e8400-e29b-41d4-a716-446655440321/metadata',
          ),
        ).send({ pr });
        expect(res.status).toBe(200);
        expect(res.body.prs).toEqual([{ ...pr, source: 'create' }]);
        // The binding lands at the located (archived) state only — no
        // orphan in the active chats dir that an unarchive would later
        // conflict with.
        const archived = await readSessionPrs(archivedSidecar);
        expect(archived?.map((p) => p.number)).toEqual([9517]);
        expect(await readSessionPrs(activeSidecar)).toBeNull();
      } finally {
        locationSpy.mockRestore();
        await fsp.rm(archivedSidecar, { force: true });
      }
    });

    it('400 invalid_session_id and no escaped write for a traversal id on the workspace route', async () => {
      const secondaryBridge = fakeBridge();
      const { app } = createWorkspaceMetadataApp(secondaryBridge);
      const service = new SessionService(WS_DIFFERENT);
      const escapedPath = service.getPrSessionPathForArchiveState(
        '../../pwn',
        'active',
      );
      await fsp.rm(escapedPath, { force: true });
      const res = await auth(
        request(app).patch(
          '/workspaces/ws-secondary/session/..%2F..%2Fpwn/metadata',
        ),
      ).send({ pr: { number: 1, url: 'https://evil.example/x' } });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_session_id');
      expect(secondaryBridge.updateMetadataCalls).toHaveLength(0);
      await expect(fsp.access(escapedPath)).rejects.toThrow();
    });

    it('400 when neither displayName nor pr is provided on the workspace route', async () => {
      const secondaryBridge = fakeBridge();
      const { app } = createWorkspaceMetadataApp(secondaryBridge);
      const res = await auth(
        request(app).patch(
          '/workspaces/ws-secondary/session/550e8400-e29b-41d4-a716-446655440321/metadata',
        ),
      ).send({});
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_metadata');
      expect(secondaryBridge.updateMetadataCalls).toHaveLength(0);
    });

    it('200 on pr-only update for a persisted (non-live) session', async () => {
      const secondaryBridge = fakeBridge({
        updateMetadataImpl: (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const { app } = createWorkspaceMetadataApp(secondaryBridge);
      const locationSpy = vi
        .spyOn(SessionService.prototype, 'getSessionLocation')
        .mockResolvedValue('active');
      try {
        const pr = { number: 9517, url: 'https://github.com/o/r/pull/9517' };
        const service = new SessionService(WS_DIFFERENT);
        await fsp.rm(
          service.getPrSessionPathForArchiveState(
            '550e8400-e29b-41d4-a716-446655440321',
            'active',
          ),
          { force: true },
        );
        const res = await auth(
          request(app).patch(
            '/workspaces/ws-secondary/session/550e8400-e29b-41d4-a716-446655440321/metadata',
          ),
        ).send({ pr });
        expect(res.status).toBe(200);
        expect(res.body.prs).toEqual([{ ...pr, source: 'create' }]);
        const sidecar = await readSessionPrs(
          service.getPrSessionPathForArchiveState(
            '550e8400-e29b-41d4-a716-446655440321',
            'active',
          ),
        );
        expect(sidecar?.map((p) => p.number)).toEqual([9517]);
      } finally {
        locationSpy.mockRestore();
      }
    });

    it('404 on unknown session', async () => {
      expectFixtureIntervalsReleased();
      const bridge = fakeBridge({
        updateMetadataImpl: (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).patch(
          '/session/550e8400-e29b-41d4-a716-446655440999/metadata',
        ),
      ).send({ displayName: 'test' });
      expect(res.status).toBe(404);
      expect(res.body.sessionId).toBe('550e8400-e29b-41d4-a716-446655440999');
    });

    it('400 invalid_metadata when displayName exceeds max length', async () => {
      const bridge = fakeBridge({
        updateMetadataImpl: () => {
          throw new InvalidSessionMetadataError(
            'displayName',
            'must be a string of at most 256 characters',
          );
        },
      });
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const res = await auth(
        request(app).patch(
          '/session/550e8400-e29b-41d4-a716-446655440321/metadata',
        ),
      ).send({ displayName: 'x'.repeat(300) });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_metadata');
    });

    it('updates the selected workspace runtime with client identity', async () => {
      const secondaryBridge = fakeBridge();
      const { app, primaryBridge } =
        createWorkspaceMetadataApp(secondaryBridge);
      const res = await auth(
        request(app).patch(
          '/workspaces/ws-secondary/session/550e8400-e29b-41d4-a716-446655440321/metadata',
        ),
      )
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ displayName: 'Secondary session' });

      expect(res.status).toBe(200);
      expect(secondaryBridge.updateMetadataCalls).toEqual([
        {
          sessionId: '550e8400-e29b-41d4-a716-446655440321',
          metadata: { displayName: 'Secondary session' },
          context: { clientId: 'client-1' },
        },
      ]);
      expect(primaryBridge.updateMetadataCalls).toEqual([]);
    });

    it('fails closed when the live session owner is unavailable', async () => {
      const secondaryBridge = fakeBridge();
      const { app, registry } = createWorkspaceMetadataApp(secondaryBridge);
      vi.spyOn(registry, 'resolveLiveSessionOwner').mockReturnValue({
        kind: 'unavailable',
      });

      const res = await auth(
        request(app).patch(
          '/workspaces/ws-secondary/session/550e8400-e29b-41d4-a716-446655440321/metadata',
        ),
      ).send({ displayName: 'Blocked' });

      expect(res.status).toBe(503);
      expect(res.body.code).toBe('workspace_runtime_unavailable');
      expect(secondaryBridge.updateMetadataCalls).toEqual([]);
    });

    it('fails closed when the selected workspace generation closes', async () => {
      const generationGuard = createWorkspaceGenerationGuard();
      const secondaryBridge = fakeBridge({
        updateMetadataImpl: (_sessionId, metadata) => {
          generationGuard.close();
          return metadata;
        },
      });
      const { app } = createWorkspaceMetadataApp(secondaryBridge, {
        generationGuard,
      });

      const res = await auth(
        request(app).patch(
          '/workspaces/ws-secondary/session/550e8400-e29b-41d4-a716-446655440321/metadata',
        ),
      ).send({ displayName: 'Blocked' });

      expect(res.status).toBe(503);
      expect(res.body.code).toBe('workspace_runtime_unavailable');
    });

    it.each([
      [{}, 'displayName'],
      [{ displayName: 123 }, 'displayName'],
      [{ displayName: '' }, 'displayName'],
      [{ displayName: '   ' }, 'displayName'],
      [{ displayName: 'bad\nname' }, 'displayName'],
    ] as const)(
      'rejects invalid workspace metadata %#',
      async (body, field) => {
        const secondaryBridge = fakeBridge();
        const { app } = createWorkspaceMetadataApp(secondaryBridge);
        const res = await auth(
          request(app).patch(
            '/workspaces/ws-secondary/session/550e8400-e29b-41d4-a716-446655440321/metadata',
          ),
        ).send(body);

        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ code: 'invalid_metadata', field });
        expect(secondaryBridge.updateMetadataCalls).toEqual([]);
      },
    );

    it('clamps workspace metadata displayName to 256 characters', async () => {
      const secondaryBridge = fakeBridge();
      const { app } = createWorkspaceMetadataApp(secondaryBridge);
      const res = await auth(
        request(app).patch(
          '/workspaces/ws-secondary/session/550e8400-e29b-41d4-a716-446655440321/metadata',
        ),
      ).send({ displayName: 'x'.repeat(300) });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        sessionId: '550e8400-e29b-41d4-a716-446655440321',
        displayName: 'x'.repeat(256),
      });
      expect(secondaryBridge.updateMetadataCalls).toEqual([
        {
          sessionId: '550e8400-e29b-41d4-a716-446655440321',
          metadata: { displayName: 'x'.repeat(256) },
        },
      ]);
    });

    it('rejects metadata updates for an untrusted workspace', async () => {
      const secondaryBridge = fakeBridge();
      const { app } = createWorkspaceMetadataApp(secondaryBridge, {
        trusted: false,
      });
      const res = await auth(
        request(app).patch(
          '/workspaces/ws-secondary/session/550e8400-e29b-41d4-a716-446655440321/metadata',
        ),
      ).send({ displayName: 'Blocked' });

      expect(res.status).toBe(403);
      expect(secondaryBridge.updateMetadataCalls).toEqual([]);
    });

    it.each(['active', 'archived'] as const)(
      'renames a persisted %s session in the selected workspace',
      async (state) => {
        const runtimeBaseDir = await fsp.mkdtemp(
          path.join(os.tmpdir(), 'qwen-workspace-metadata-'),
        );
        const sessionId = `550e8400-e29b-41d4-a716-4466554400${
          state === 'active' ? '31' : '32'
        }`;
        const chatsDir = path.join(
          new Storage(WS_DIFFERENT, runtimeBaseDir).getProjectDir(),
          'chats',
          ...(state === 'archived' ? ['archive'] : []),
        );
        const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
        await fsp.mkdir(chatsDir, { recursive: true });
        await fsp.writeFile(
          filePath,
          `${JSON.stringify({
            uuid: 'record-1',
            parentUuid: null,
            sessionId,
            timestamp: '2026-05-17T12:00:00.000Z',
            type: 'user',
            message: { role: 'user', parts: [{ text: 'original' }] },
            cwd: WS_DIFFERENT,
          })}\n`,
          'utf8',
        );
        const secondaryBridge = fakeBridge({
          updateMetadataImpl: () => {
            throw new SessionNotFoundError(sessionId);
          },
        });
        const { app } = createWorkspaceMetadataApp(secondaryBridge, {
          sessionRuntimeBaseDir: runtimeBaseDir,
        });

        try {
          const versionBefore = secondaryBridge.getSessionCatalogVersion();
          const res = await auth(
            request(app).patch(
              `/workspaces/ws-secondary/session/${sessionId}/metadata`,
            ),
          ).send({ displayName: 'Persisted rename' });
          expect(res.status).toBe(200);
          expect(res.body).toEqual({
            sessionId,
            displayName: 'Persisted rename',
          });
          expect(await fsp.readFile(filePath, 'utf8')).toContain(
            'Persisted rename',
          );
          // A persisted rename changes what the catalog serves, so it must
          // advance the same revision the live rename path marks.
          expect(
            secondaryBridge.getSessionCatalogVersion().revision,
          ).toBeGreaterThan(versionBefore.revision);
        } finally {
          await fsp.rm(runtimeBaseDir, { recursive: true, force: true });
        }
      },
    );

    it('applies no durable rename when the pr sidecar write fails in the non-live fallback', async () => {
      // A combined displayName+pr PATCH on a non-live session persists two
      // writes sequentially and advances the catalog revision only after
      // BOTH succeed. The sidecar write must run first: when it fails, the
      // client receives a total-failure response, and nothing durable may
      // be left behind unannounced.
      const runtimeBaseDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-workspace-metadata-prfail-'),
      );
      const sessionId = '550e8400-e29b-41d4-a716-446655440035';
      const chatsDir = path.join(
        new Storage(WS_DIFFERENT, runtimeBaseDir).getProjectDir(),
        'chats',
      );
      const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
      await fsp.mkdir(chatsDir, { recursive: true });
      await fsp.writeFile(
        filePath,
        `${JSON.stringify({
          uuid: 'record-1',
          parentUuid: null,
          sessionId,
          timestamp: '2026-05-17T12:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'original' }] },
          cwd: WS_DIFFERENT,
        })}\n`,
        'utf8',
      );
      const secondaryBridge = fakeBridge({
        updateMetadataImpl: () => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const { app } = createWorkspaceMetadataApp(secondaryBridge, {
        sessionRuntimeBaseDir: runtimeBaseDir,
      });
      const service = new SessionService(WS_DIFFERENT, {
        runtimeBaseDir,
      });
      const sidecarPath = service.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      // Force the sidecar write to fail: a directory squatting the file
      // path makes both the read and the write fail with EISDIR.
      await fsp.mkdir(sidecarPath, { recursive: true });

      try {
        const versionBefore = secondaryBridge.getSessionCatalogVersion();
        const res = await auth(
          request(app).patch(
            `/workspaces/ws-secondary/session/${sessionId}/metadata`,
          ),
        ).send({
          displayName: 'Doomed rename',
          pr: { number: 9517, url: 'https://github.com/o/r/pull/9517' },
        });
        expect(res.status).toBe(500);
        // The failed sidecar write must not strand a durable rename that
        // the 500 response never announces.
        expect(await fsp.readFile(filePath, 'utf8')).not.toContain(
          'Doomed rename',
        );
        expect(secondaryBridge.getSessionCatalogVersion().revision).toBe(
          versionBefore.revision,
        );

        // CONTROL: once the sidecar path is writable, the same combined
        // request applies both mutations and advances the catalog revision.
        await fsp.rm(sidecarPath, { recursive: true, force: true });
        const retry = await auth(
          request(app).patch(
            `/workspaces/ws-secondary/session/${sessionId}/metadata`,
          ),
        ).send({
          displayName: 'Doomed rename',
          pr: { number: 9517, url: 'https://github.com/o/r/pull/9517' },
        });
        expect(retry.status).toBe(200);
        expect(retry.body.displayName).toBe('Doomed rename');
        expect(retry.body.prs).toEqual([
          {
            number: 9517,
            url: 'https://github.com/o/r/pull/9517',
            source: 'create',
          },
        ]);
        expect(await fsp.readFile(filePath, 'utf8')).toContain('Doomed rename');
        expect(
          secondaryBridge.getSessionCatalogVersion().revision,
        ).toBeGreaterThan(versionBefore.revision);
      } finally {
        await fsp.rm(runtimeBaseDir, { recursive: true, force: true });
      }
    });

    it('returns 404 for a missing persisted session and 409 for a store conflict', async () => {
      const runtimeBaseDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-workspace-metadata-conflict-'),
      );
      const sessionId = '550e8400-e29b-41d4-a716-446655440033';
      const secondaryBridge = fakeBridge({
        updateMetadataImpl: () => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const { app } = createWorkspaceMetadataApp(secondaryBridge, {
        sessionRuntimeBaseDir: runtimeBaseDir,
      });
      const patchMetadata = () =>
        auth(
          request(app).patch(
            `/workspaces/ws-secondary/session/${sessionId}/metadata`,
          ),
        ).send({ displayName: 'Rename' });

      try {
        const versionBefore = secondaryBridge.getSessionCatalogVersion();
        expect((await patchMetadata()).status).toBe(404);

        const chatsDir = path.join(
          new Storage(WS_DIFFERENT, runtimeBaseDir).getProjectDir(),
          'chats',
        );
        const record = `${JSON.stringify({
          uuid: 'record-1',
          parentUuid: null,
          sessionId,
          timestamp: '2026-05-17T12:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'original' }] },
          cwd: WS_DIFFERENT,
        })}\n`;
        await fsp.mkdir(path.join(chatsDir, 'archive'), { recursive: true });
        await Promise.all([
          fsp.writeFile(path.join(chatsDir, `${sessionId}.jsonl`), record),
          fsp.writeFile(
            path.join(chatsDir, 'archive', `${sessionId}.jsonl`),
            record,
          ),
        ]);

        const conflict = await patchMetadata();
        expect(conflict.status).toBe(409);
        expect(conflict.body).toMatchObject({
          code: 'session_conflict',
          sessionId,
        });
        // Neither the 404 nor the 409 path renames anything, so neither may
        // advance the catalog revision.
        expect(secondaryBridge.getSessionCatalogVersion().revision).toBe(
          versionBefore.revision,
        );
      } finally {
        await fsp.rm(runtimeBaseDir, { recursive: true, force: true });
      }
    });

    it('rejects a rename when the session is live in another workspace runtime', async () => {
      const runtimeBaseDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-workspace-metadata-live-owner-'),
      );
      const sessionId = '550e8400-e29b-41d4-a716-446655440034';
      const chatsDir = path.join(
        new Storage(WS_DIFFERENT, runtimeBaseDir).getProjectDir(),
        'chats',
      );
      const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
      await fsp.mkdir(chatsDir, { recursive: true });
      await fsp.writeFile(
        filePath,
        `${JSON.stringify({
          uuid: 'record-1',
          parentUuid: null,
          sessionId,
          timestamp: '2026-05-17T12:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'original' }] },
          cwd: WS_DIFFERENT,
        })}\n`,
        'utf8',
      );
      const primaryBridge = fakeBridge({
        summaryImpl: (id: string) => ({
          sessionId: id,
          workspaceCwd: WS_BOUND,
          createdAt: '2026-05-17T12:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
        }),
      });
      const secondaryBridge = fakeBridge({
        updateMetadataImpl: () => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const { app } = createWorkspaceMetadataApp(secondaryBridge, {
        sessionRuntimeBaseDir: runtimeBaseDir,
        primaryBridge,
      });

      try {
        const res = await auth(
          request(app).patch(
            `/workspaces/ws-secondary/session/${sessionId}/metadata`,
          ),
        ).send({ displayName: 'Live elsewhere' });

        expect(res.status).toBe(409);
        expect(res.body).toMatchObject({
          code: 'session_workspace_conflict',
          sessionId,
          workspaceCwd: WS_DIFFERENT,
          liveWorkspaceCwd: WS_BOUND,
          liveWorkspaceId: 'ws-primary',
        });
        expect(secondaryBridge.updateMetadataCalls).toEqual([]);
        expect(primaryBridge.updateMetadataCalls).toEqual([]);
        expect(await fsp.readFile(filePath, 'utf8')).not.toContain(
          'Live elsewhere',
        );
      } finally {
        await fsp.rm(runtimeBaseDir, { recursive: true, force: true });
      }
    });
  });
});
