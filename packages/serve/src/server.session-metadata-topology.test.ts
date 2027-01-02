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
  expectReleaseRecord,
  fakeDaemonLog,
} from './__tests__/server-test-fixture.js';
import type { FakeBridge } from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  readSessionPrs,
  upsertSessionPr,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  InvalidSessionMetadataError,
  SessionNotFoundError,
  SessionBusyError,
  SessionLimitExceededError,
  SystemOverloadedError,
  TotalSessionLimitExceededError,
} from './acp-session-bridge.js';
import type { ServeOptions } from './types.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
} from './workspace-registry.js';
import type { WorkspaceGenerationGuard } from './workspace-registry.js';
import type { AddressInfo } from 'node:net';
import {
  SubSessionLaunchRefusal,
  type SubSessionLauncher,
} from './create-sub-session.js';
import { ManagedLocalSubSessionClientError } from './managed-local-sub-session.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';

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
            'must be a string of at most 200 characters',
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

    it('clamps workspace metadata displayName to 200 characters', async () => {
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
        displayName: 'x'.repeat(200),
      });
      expect(secondaryBridge.updateMetadataCalls).toEqual([
        {
          sessionId: '550e8400-e29b-41d4-a716-446655440321',
          metadata: { displayName: 'x'.repeat(200) },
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

describe('createServeApp session side-task and fork topology', () => {
  describe('POST /session/:id/side-task (skill-detail redaction, #9234)', () => {
    it('redacts skill bodies from the side-task response replay arrays', async () => {
      const commandsEvent = {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'side-task-session',
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [{ name: 'help', description: 'Help' }],
            _meta: {
              availableSkills: ['bugfix'],
              availableSkillDetails: [
                { name: 'bugfix', body: 'x'.repeat(600_000) },
              ],
            },
          },
        },
      } satisfies BridgeEvent;
      const bridge = fakeBridge();
      bridge.createSideTaskSession = vi.fn(async () => ({
        sessionId: 'side-task-session',
        workspaceCwd: WS_BOUND,
        attached: false,
        clientId: 'client-side-task',
        state: {},
        liveJournal: [commandsEvent],
      }));
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'side-task-redaction',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge,
        generationGuard: createWorkspaceGenerationGuard(),
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { workspaceRegistry: createWorkspaceRegistry([runtime]) },
      );

      const res = await request(app)
        .post('/session/source-session/side-task')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ name: 'follow-up' });

      expect(res.status).toBe(201);
      const journal = res.body.liveJournal as Array<{
        data: { update: Record<string, unknown> };
      }>;
      const update = journal[0]!.data.update;
      expect(update['sessionUpdate']).toBe('available_commands_update');
      expect(update['availableCommands']).toEqual([
        { name: 'help', description: 'Help' },
      ]);
      const meta = update['_meta'] as Record<string, unknown>;
      expect(meta['availableSkills']).toEqual(['bugfix']);
      expect(meta).not.toHaveProperty('availableSkillDetails');
      expect(JSON.stringify(res.body)).not.toContain('x'.repeat(64));
    });

    it.each([
      {
        label: 'fresh child',
        attached: false,
        killMode: 'true' as const,
        removeMode: 'true' as const,
        outcome: 'removed',
        expectedMessage: 'side task reaped (caller disconnected)',
      },
      {
        label: 'still in use',
        attached: false,
        killMode: 'false' as const,
        removeMode: 'true' as const,
        outcome: 'kept',
        expectedMessage: 'side task kept (caller disconnected)',
      },
      {
        label: 'kill threw',
        attached: false,
        killMode: 'throw' as const,
        removeMode: 'true' as const,
        outcome: 'failed',
        expectedMessage: 'side task kill failed (caller disconnected)',
      },
      {
        label: 'transcript kept',
        attached: false,
        killMode: 'true' as const,
        removeMode: 'false' as const,
        outcome: 'transcript-kept',
        expectedMessage:
          'side task killed but transcript kept (caller disconnected)',
      },
      {
        label: 'transcript removal threw',
        attached: false,
        killMode: 'true' as const,
        removeMode: 'throw' as const,
        outcome: 'transcript-removal-failed',
        expectedMessage:
          'side task killed but transcript removal failed (caller disconnected)',
      },
      {
        label: 'attached caller',
        attached: true,
        killMode: 'true' as const,
        removeMode: 'true' as const,
        outcome: 'detached',
        expectedMessage: 'side task detached (caller disconnected)',
      },
    ])(
      'reaps a side task ($label) when the caller disconnects mid-create',
      async ({ attached, killMode, removeMode, outcome, expectedMessage }) => {
        // Same predicate as the post-spawn reap. A fresh child is killed,
        // removed and dropped from the catalog; an already-attached caller
        // is detached instead, so its attach ref does not stay registered
        // forever. A refused kill means the task is still in use — adopted
        // in the window, or the runtime is draining — so its transcript and
        // catalog entry must survive; a refused or throwing removal after a
        // successful kill keeps the transcript without bumping the catalog and
        // names the stage that failed rather than claiming a reap or a failed
        // kill.
        let createStarted!: () => void;
        const started = new Promise<void>((r) => {
          createStarted = r;
        });
        let releaseCreate!: () => void;
        const gate = new Promise<void>((r) => {
          releaseCreate = r;
        });
        const daemonLog = fakeDaemonLog();
        const bridge = fakeBridge({
          killImpl: async () => {
            if (killMode === 'throw') throw new Error('bridge kill boom');
            return killMode === 'true';
          },
          // A refused kill with nobody attached is the drain shape: the
          // record must not claim a second client.
          summaryImpl: (sessionId) => ({
            sessionId,
            workspaceCwd: WS_BOUND,
            createdAt: '2026-01-01T00:00:00.000Z',
            clientCount: 0,
            hasActivePrompt: false,
          }),
        });
        bridge.createSideTaskSession = vi.fn(async () => {
          createStarted();
          await gate;
          return {
            sessionId: 'side-task-disconnected',
            workspaceCwd: WS_BOUND,
            attached,
            clientId: 'client-side-task',
            state: {},
          };
        });
        const runtime = makeWorkspaceRuntimeForTest({
          workspaceId: 'side-task-disconnect',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge,
          generationGuard: createWorkspaceGenerationGuard(),
        });
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { workspaceRegistry: createWorkspaceRegistry([runtime]), daemonLog },
        );
        const revisionBefore = bridge.getSessionCatalogVersion().revision;
        const removeSpy = vi
          .spyOn(SessionService.prototype, 'removeSession')
          .mockImplementation(async () => {
            if (removeMode === 'throw') throw new Error('store write boom');
            return removeMode === 'true';
          });
        const server = app.listen(0, '127.0.0.1');
        await new Promise<void>((resolve) => server.once('listening', resolve));
        const port = (server.address() as AddressInfo).port;
        let responseClosed!: () => void;
        const closed = new Promise<void>((r) => {
          responseClosed = r;
        });
        server.on('request', (_req, res) => {
          res.once('close', () => responseClosed());
        });

        try {
          const http = await import('node:http');
          const body = JSON.stringify({ name: 'follow-up' });
          const httpReq = http.request({
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: '/session/source-session/side-task',
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
              host: `127.0.0.1:${baseOpts.port}`,
            },
          });
          httpReq.on('error', () => {});
          httpReq.write(body);
          httpReq.end();
          await started;
          httpReq.destroy();
          await closed;
          releaseCreate();
          if (attached) {
            await vi.waitFor(() =>
              expect(bridge.detachCalls.map((c) => c.sessionId)).toContain(
                'side-task-disconnected',
              ),
            );
            expect(bridge.killCalls).toEqual([]);
          } else {
            await vi.waitFor(() =>
              expect(bridge.killCalls.map((c) => c.sessionId)).toContain(
                'side-task-disconnected',
              ),
            );
            if (killMode === 'true') {
              // The kill alone is not the cleanup: the persisted directory
              // must go too, or a disconnected caller leaves it behind.
              await vi.waitFor(() =>
                expect(removeSpy).toHaveBeenCalledWith(
                  'side-task-disconnected',
                ),
              );
            }
          }
          // The outcome line is the last step of every arm, so waiting on it
          // also settles the assertions below that expect nothing happened.
          const expectedCtx: Record<string, unknown> = {
            sessionId: 'side-task-disconnected',
            outcome,
          };
          if (outcome === 'kept') expectedCtx['clientCount'] = 0;
          if (outcome === 'failed') expectedCtx['error'] = 'bridge kill boom';
          if (outcome === 'transcript-removal-failed') {
            expectedCtx['error'] = 'store write boom';
          }
          await vi.waitFor(() =>
            expectReleaseRecord(
              daemonLog,
              expectedMessage,
              expectedCtx,
              outcome,
            ),
          );
          if (outcome !== 'removed') {
            expect(daemonLog.info.mock.calls.map((c) => c[0])).not.toContain(
              'side task reaped (caller disconnected)',
            );
            expect(daemonLog.warn.mock.calls.map((c) => c[0])).not.toContain(
              'side task reaped (caller disconnected)',
            );
          }
          if (killMode !== 'true' && !attached) {
            expect(removeSpy).not.toHaveBeenCalled();
          }
          expect(bridge.getSessionCatalogVersion().revision).toBe(
            revisionBefore + (outcome === 'removed' ? 1 : 0),
          );
        } finally {
          releaseCreate();
          removeSpy.mockRestore();
          await new Promise((resolve) => server.close(resolve));
        }
      },
    );

    it('rolls back a non-attached side task (kill, remove, catalog mark) when the generation closes mid-create', async () => {
      const generationGuard = createWorkspaceGenerationGuard();
      const bridge = fakeBridge();
      bridge.createSideTaskSession = vi.fn(async () => {
        // The runtime generation closes between create and the post-create
        // assertion — the route must roll the fresh side task back.
        generationGuard.close();
        return {
          sessionId: 'side-task-rollback',
          workspaceCwd: WS_BOUND,
          attached: false,
          clientId: 'client-side-task',
          state: {},
          liveJournal: [],
        };
      });
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'side-task-rollback-ws',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge,
        generationGuard,
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { workspaceRegistry: createWorkspaceRegistry([runtime]) },
      );
      const revisionBefore = bridge.getSessionCatalogVersion().revision;
      const removeSpy = vi
        .spyOn(SessionService.prototype, 'removeSession')
        .mockResolvedValue(true);

      try {
        const res = await request(app)
          .post('/session/source-session/side-task')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ name: 'follow-up' });

        expect(res.status).toBe(503);
        expect(res.body.code).toBe('workspace_runtime_unavailable');
        expect(bridge.killCalls).toEqual([
          {
            sessionId: 'side-task-rollback',
            opts: { requireZeroAttaches: true },
          },
        ]);
        expect(removeSpy).toHaveBeenCalledWith('side-task-rollback');
        // Rolling the fresh side task out of the catalog must advance the
        // catalog clock for version-watching clients.
        expect(bridge.getSessionCatalogVersion().revision).toBe(
          revisionBefore + 1,
        );
      } finally {
        removeSpy.mockRestore();
      }
    });
  });

  describe('POST /session/:id/fork', () => {
    it('does not launch through a closed runtime generation', async () => {
      const generationGuard = createWorkspaceGenerationGuard();
      generationGuard.close();
      const bridge = fakeBridge();
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'fork-primary',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge,
        generationGuard,
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { workspaceRegistry: createWorkspaceRegistry([runtime]) },
      );

      const res = await request(app)
        .post('/session/session-A/fork')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ directive: 'review the current code' });

      expect(res.status).toBe(503);
      expect(res.body.code).toBe('workspace_runtime_unavailable');
      expect(bridge.forkCalls).toEqual([]);
    });

    it('202 with directive and client identity on success', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session/session-A/fork')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ directive: 'review the current code' });

      expect(res.status).toBe(202);
      expect(res.body).toEqual({
        sessionId: 'session-A',
        description: 'review the current code',
        launched: true,
      });
      expect(bridge.forkCalls).toEqual([
        {
          sessionId: 'session-A',
          directive: 'review the current code',
          context: { clientId: 'client-1' },
        },
      ]);
    });

    it('400 when directive is missing or empty', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });

      const missing = await request(app)
        .post('/session/session-A/fork')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});
      expect(missing.status).toBe(400);
      expect(missing.body.code).toBe('missing_directive');

      const empty = await request(app)
        .post('/session/session-A/fork')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ directive: '   ' });
      expect(empty.status).toBe(400);
      expect(empty.body.code).toBe('missing_directive');
      expect(bridge.forkCalls).toEqual([]);
    });

    it('404 when bridge throws SessionNotFoundError', async () => {
      const bridge = fakeBridge({
        launchSessionForkAgentImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session/missing/fork')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ directive: 'review the current code' });

      expect(res.status).toBe(404);
      expect(res.body.sessionId).toBe('missing');
    });

    it('409 when bridge reports the session is busy', async () => {
      const bridge = fakeBridge({
        launchSessionForkAgentImpl: async (sessionId) => {
          throw new SessionBusyError(
            sessionId,
            'Cannot fork while a response or tool call is in progress',
          );
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session/session-A/fork')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ directive: 'review the current code' });

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        code: 'session_busy',
        sessionId: 'session-A',
      });
      expect(res.headers['retry-after']).toBe('5');
    });
  });

  describe('GET /session/:id/tasks?includeSubSessions=true', () => {
    const appWithOutgoing = (
      listOutgoing: SubSessionLauncher['listOutgoing'],
    ) => {
      const app = createServeApp(baseOpts, undefined, {
        bridge: fakeBridge({
          sessionTasksImpl: async (sessionId) => ({
            v: 1,
            sessionId,
            now: 5_000,
            tasks: [],
          }),
        }),
      });
      (
        app.locals as {
          subSessionLauncherFor?: () => Partial<SubSessionLauncher> | undefined;
        }
      ).subSessionLauncherFor = () => ({ listOutgoing });
      return app;
    };
    const get = (app: ReturnType<typeof createServeApp>, query = '') =>
      request(app)
        .get(`/session/session-A/tasks${query}`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

    it('lists the sends the daemon reports back beside the child tasks', async () => {
      const listOutgoing = vi.fn(() => [
        {
          id: 'kid',
          sessionId: 'kid',
          workspaceCwd: '/work/b',
          label: 'look',
          status: 'running' as const,
          startTime: 1_000,
          byPerson: true,
        },
        {
          id: 'kid:p2',
          sessionId: 'kid',
          workspaceCwd: '/work/b',
          label: 'again',
          status: 'completed' as const,
          startTime: 2_000,
          endTime: 2_500,
          byPerson: false,
        },
      ]);
      const res = await get(
        appWithOutgoing(listOutgoing),
        '?includeSubSessions=true',
      );
      expect(res.status).toBe(200);
      expect(listOutgoing).toHaveBeenCalledWith('session-A');
      expect(res.body.tasks).toEqual([]);
      expect(res.body.subSessions).toEqual([
        expect.objectContaining({
          kind: 'session',
          id: 'kid',
          runtimeMs: 4_000,
        }),
        expect.objectContaining({ id: 'kid:p2', runtimeMs: 500 }),
      ]);
    });

    it('lists launches on a linked daemon only to clients that ask for them', async () => {
      const listOutgoing = vi.fn(() => [
        {
          id: 'here',
          sessionId: 'here',
          workspaceCwd: '/work/b',
          label: 'local',
          status: 'running' as const,
          startTime: 1_000,
          byPerson: false,
          waitingForInput: false,
        },
        {
          id: 'there',
          sessionId: 'there',
          workspaceCwd: '/srv/b',
          label: 'remote',
          status: 'running' as const,
          startTime: 1_000,
          byPerson: false,
          waitingForInput: false,
          daemonLink: 'devbox',
        },
        {
          id: 'ms-1:mt-1',
          sessionId: 'ms-1',
          workspaceCwd: 'managed:ws_alpha',
          label: 'managed',
          status: 'running' as const,
          startTime: 1_000,
          byPerson: false,
          waitingForInput: false,
          managedWorkspaceId: 'ws_alpha',
          managedWorkspaceDisplayName: 'Alpha',
          managedTurnId: 'mt-1',
        },
      ]);
      const app = appWithOutgoing(listOutgoing);
      const legacy = await get(app, '?includeSubSessions=true');
      expect(
        legacy.body.subSessions.map((task: { id: string }) => task.id),
      ).toEqual(['here']);
      const current = await get(
        app,
        '?includeSubSessions=true&includeRemoteSubSessions=true',
      );
      expect(current.body.subSessions).toEqual([
        expect.objectContaining({ id: 'here' }),
        expect.objectContaining({ id: 'there', daemonLink: 'devbox' }),
      ]);
      const withManaged = await get(
        app,
        '?includeSubSessions=true&includeManagedSubSessions=true',
      );
      expect(withManaged.body.subSessions).toEqual([
        expect.objectContaining({ id: 'here' }),
        expect.objectContaining({
          id: 'ms-1:mt-1',
          managedWorkspaceId: 'ws_alpha',
          managedTurnId: 'mt-1',
        }),
      ]);
    });

    it('leaves them out unless asked', async () => {
      const listOutgoing = vi.fn(() => []);
      const res = await get(appWithOutgoing(listOutgoing));
      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty('subSessions');
      expect(listOutgoing).not.toHaveBeenCalled();
    });
  });

  describe('POST /session/:id/sub-sessions', () => {
    const appWithLauncher = (
      launchForPerson: SubSessionLauncher['launchForPerson'] | undefined,
      managedSubSessionBinding?: string,
    ) => {
      const opts = managedSubSessionBinding
        ? { ...baseOpts, requireAuth: true, token: 'test-send' }
        : baseOpts;
      const app = createServeApp(opts, undefined, {
        bridge: fakeBridge(),
        managedSubSessionBinding,
        managedLocalWeb: managedSubSessionBinding
          ? {
              javaUrl: 'http://127.0.0.1:18080',
              signingKey: 'test',
              tenantId: 'tenant',
              actorId: 'actor',
              agentId: 'qwen-code',
              productScope: 'local',
            }
          : undefined,
      });
      (
        app.locals as {
          subSessionLauncherFor?: () => Partial<SubSessionLauncher> | undefined;
        }
      ).subSessionLauncherFor = () =>
        launchForPerson ? { launchForPerson } : undefined;
      return app;
    };
    const post = (app: ReturnType<typeof createServeApp>, body: object) =>
      request(app)
        .post('/session/session-A/sub-sessions')
        .set('Authorization', 'Bearer test-send')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send(body);

    it('202 runs the send on the caller launcher with the open session as caller', async () => {
      const launchForPerson = vi.fn(async () => ({
        sessionId: 'kid',
        workspaceCwd: '/work/b',
        taskId: 'kid:p1',
        result: 'not returned',
      }));
      const res = await post(appWithLauncher(launchForPerson), {
        prompt: '  look  ',
        workspace: '/work/b',
        targetSessionId: 'kid',
      });
      expect(res.status).toBe(202);
      expect(res.body).toEqual({
        sessionId: 'kid',
        workspaceCwd: '/work/b',
        taskId: 'kid:p1',
      });
      expect(launchForPerson).toHaveBeenCalledWith({
        callerSessionId: 'session-A',
        prompt: 'look',
        workspace: '/work/b',
        sessionId: 'kid',
      });
    });

    it.each([
      ['worker_node_offline', 409],
      ['worker_gateway_unavailable', 503],
      ['request_timeout', 504],
    ] as const)('reports %s to Managed senders', async (code, status) => {
      const res = await post(
        appWithLauncher(async () => {
          throw new ManagedLocalSubSessionClientError(
            code,
            'unavailable',
            status,
          );
        }),
        { prompt: 'run', workspace: 'managed:pw_1' },
      );
      expect(res.status).toBe(status);
      expect(res.body).toEqual({ code, error: 'unavailable' });
    });

    it.each([undefined, 'current'])(
      'rejects a stale binding without launching locally (%s)',
      async (binding) => {
        const launch = vi.fn();
        const res = await post(appWithLauncher(launch, binding), {
          prompt: 'run',
          workspace: 'managed:ws',
          managedSubSessionBinding: 'other',
        });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('managed_sub_session_binding_mismatch');
        expect(launch).not.toHaveBeenCalled();
      },
    );

    it.each(['managed:', 'managed:../docs', 'managed:two words', 'local'])(
      'rejects malformed bound target %s before launch',
      async (workspace) => {
        const launch = vi.fn();
        const res = await post(appWithLauncher(launch, 'current'), {
          prompt: 'run',
          workspace,
          managedSubSessionBinding: 'current',
        });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_sub_session_workspace');
        expect(launch).not.toHaveBeenCalled();
      },
    );

    it.each([undefined, 'current'])(
      '202 forwards managed workspace fields for managed:<workspaceId> targets (binding %s)',
      async (managedSubSessionBinding) => {
        const launchForPerson = vi.fn(async () => ({
          sessionId: 'ms_1',
          taskId: 'ms_1:mt_1',
          managedWorkspaceId: 'ws_alpha',
          managedWorkspaceDisplayName: 'Alpha',
          managedTurnId: 'mt_1',
        }));
        const res = await post(appWithLauncher(launchForPerson, 'current'), {
          managedSubSessionBinding,
          prompt: 'run managed',
          workspace: 'managed:ws_alpha',
          idempotencyKey: 'send-1',
        });
        expect(launchForPerson).toHaveBeenCalledWith(
          expect.objectContaining({ idempotencyKey: 'send-1' }),
        );
        expect(res.status).toBe(202);
        expect(res.body).toEqual({
          sessionId: 'ms_1',
          taskId: 'ms_1:mt_1',
          managedWorkspaceId: 'ws_alpha',
          managedWorkspaceDisplayName: 'Alpha',
          managedTurnId: 'mt_1',
        });
      },
    );

    it.each([
      [{}, 'invalid_sub_session_prompt'],
      [
        { prompt: 'p', workspace: 'managed:ws', idempotencyKey: '' },
        'invalid_sub_session_idempotency_key',
      ],
      [{ prompt: 'p', daemon: null }, 'invalid_sub_session_daemon'],
      [{ prompt: 'p', daemon: 'bad link' }, 'invalid_sub_session_daemon'],
      [{ prompt: 'p', daemon: 'devbox' }, 'invalid_sub_session_workspace'],
      [
        {
          prompt: 'p',
          daemon: 'devbox',
          workspace: 'repo',
          targetSessionId: 'bad',
        },
        'invalid_sub_session_target',
      ],
      [{ prompt: '   ' }, 'invalid_sub_session_prompt'],
      [{ prompt: 'p', workspace: 'a\nb' }, 'invalid_sub_session_workspace'],
      [{ prompt: 'p', workspace: 7 }, 'invalid_sub_session_workspace'],
      [{ prompt: 'p', targetSessionId: '' }, 'invalid_sub_session_target'],
    ])('400 for %j', async (body, code) => {
      const launchForPerson = vi.fn();
      const res = await post(appWithLauncher(launchForPerson), body);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe(code);
      expect(launchForPerson).not.toHaveBeenCalled();
    });

    it("409 carries the launcher's refusal", async () => {
      const res = await post(
        appWithLauncher(async () => {
          throw new Error('Workspace /work/b is not trusted.');
        }),
        { prompt: 'p', workspace: '/work/b' },
      );
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        code: 'sub_session_send_refused',
        error: 'Workspace /work/b is not trusted.',
      });
    });

    it('keeps the usual status for typed errors', async () => {
      const res = await post(
        appWithLauncher(async () => {
          throw new SessionNotFoundError('session-A');
        }),
        { prompt: 'p' },
      );
      expect(res.status).toBe(404);
    });

    it('409 forwards a pre-dispatch launch refusal reason', async () => {
      const res = await post(
        appWithLauncher(async () => {
          throw new SubSessionLaunchRefusal(
            'too_many',
            'Too many concurrent sub-sessions.',
          );
        }),
        { prompt: 'p' },
      );
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        code: 'sub_session_send_refused',
        reason: 'too_many',
        error: 'Too many concurrent sub-sessions.',
      });
    });

    it('501 when the runtime has no launcher', async () => {
      const res = await post(appWithLauncher(undefined), { prompt: 'p' });
      expect(res.status).toBe(501);
      expect(res.body.code).toBe('sub_session_send_unavailable');
    });
  });

  describe('POST /session/:id/cd', () => {
    it('returns 503 when the generation closes during changeSessionCwd', async () => {
      const generationGuard = createWorkspaceGenerationGuard();
      const bridge = fakeBridge({
        changeSessionCwdImpl: async (sessionId, req) => {
          generationGuard.close();
          return {
            sessionId,
            previousCwd: '/fake/previous',
            newCwd: req.path,
            warnings: [],
          };
        },
      });
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'cd-primary',
        workspaceCwd: WS_BOUND,
        primary: true,
        bridge,
        generationGuard,
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { workspaceRegistry: createWorkspaceRegistry([runtime]) },
      );

      const res = await request(app)
        .post('/session/cd-session/cd')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ path: `${WS_BOUND}/subdir` });

      expect(res.status).toBe(503);
      expect(res.body.code).toBe('workspace_runtime_unavailable');
      expect(bridge.changeSessionCwdCalls).toHaveLength(1);
    });
  });

  describe('POST /session/:id/language', () => {
    it('200 with language result on success', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/language')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ language: 'zh', syncOutputLanguage: true });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        language: 'zh',
        outputLanguage: 'Chinese',
        refreshed: true,
      });
      expect(bridge.setLanguageCalls).toHaveLength(1);
      expect(bridge.setLanguageCalls[0]).toMatchObject({
        sessionId: 'session-A',
        params: { language: 'zh', syncOutputLanguage: true },
      });
    });

    it('syncOutputLanguage defaults to false when omitted', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/language')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ language: 'en' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        language: 'en',
        outputLanguage: null,
        refreshed: false,
      });
      expect(bridge.setLanguageCalls[0]?.params.syncOutputLanguage).toBe(false);
    });

    it('passes client identity context into the bridge', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/language')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ language: 'ja' });
      expect(res.status).toBe(200);
      expect(bridge.setLanguageCalls[0]?.context).toEqual({
        clientId: 'client-1',
      });
    });

    it('400 on missing or invalid language code', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const missing = await request(app)
        .post('/session/session-A/language')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});
      expect(missing.status).toBe(400);
      expect(missing.body.code).toBe('invalid_language');
      expect(missing.body.allowed).toContain('zh');
      expect(missing.body.allowed).toContain('auto');

      const unknown = await request(app)
        .post('/session/session-A/language')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ language: 'xx-invalid' });
      expect(unknown.status).toBe(400);
      expect(bridge.setLanguageCalls).toHaveLength(0);
    });

    it('400 when syncOutputLanguage is non-boolean', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/language')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ language: 'zh', syncOutputLanguage: 'yes' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_sync_flag');
      expect(bridge.setLanguageCalls).toHaveLength(0);
    });

    it('404 when bridge reports unknown session', async () => {
      const bridge = fakeBridge({
        setLanguageImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/missing/language')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ language: 'zh' });
      expect(res.status).toBe(404);
      expect(res.body.sessionId).toBe('missing');
    });

    it('500 when bridge throws an unexpected error', async () => {
      const bridge = fakeBridge({
        setLanguageImpl: async () => {
          throw new Error('unexpected failure');
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/session-A/language')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ language: 'zh' });
      expect(res.status).toBe(500);
      expect(res.body).toMatchObject({ error: expect.any(String) });
    });
  });

  describe('POST /language', () => {
    it('accepts a client id known only to a secondary runtime', async () => {
      const primaryBridge = Object.assign(fakeBridge(), {
        setUserLanguage: vi.fn().mockResolvedValue({
          language: 'zh',
          sessions: 0,
          failed: 0,
        }),
      });
      const secondaryBridge = Object.assign(
        fakeBridge({ knownClientIds: ['secondary-client'] }),
        {
          setUserLanguage: vi.fn().mockResolvedValue({
            language: 'zh',
            sessions: 0,
            failed: 0,
          }),
        },
      );
      const workspaceRegistry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'primary-id',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'secondary-id',
          workspaceCwd: '/workspace/secondary',
          primary: false,
          bridge: secondaryBridge,
        }),
      ]);
      const app = createServeApp(baseOpts, undefined, {
        bridge: primaryBridge,
        workspaceRegistry,
        persistSetting: vi.fn().mockResolvedValue(undefined),
      });

      const res = await request(app)
        .post('/language')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('X-Qwen-Client-Id', 'secondary-client')
        .send({ language: 'zh' });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ language: 'zh' });
    });

    it('is not registered when settings persistence is unavailable', async () => {
      const app = createServeApp(baseOpts, undefined, {
        bridge: fakeBridge(),
      });

      const res = await request(app)
        .post('/language')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ language: 'zh' });

      expect(res.status).toBe(404);
    });
  });

  describe('session limit (chiga0 Rec 3 — --max-sessions)', () => {
    it('503 + Retry-After + structured error when bridge throws SessionLimitExceededError', async () => {
      const bridge = fakeBridge({
        spawnImpl: async () => {
          throw new SessionLimitExceededError(20);
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: '/work/a' });
      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('5');
      expect(res.body).toMatchObject({
        code: 'session_limit_exceeded',
        limit: 20,
        scope: 'workspace',
      });
    });

    it('503 + Retry-After + total scope and daemon log when bridge throws TotalSessionLimitExceededError', async () => {
      const bridge = fakeBridge({
        spawnImpl: async () => {
          throw new TotalSessionLimitExceededError(10);
        },
      });
      const daemonLog = fakeDaemonLog();
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        daemonLog,
      });
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: '/work/a' });
      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('5');
      expect(res.body).toMatchObject({
        code: 'session_limit_exceeded',
        limit: 10,
        scope: 'total',
      });
      expect(daemonLog.warn).toHaveBeenCalledWith(
        'total session admission rejected',
        expect.objectContaining({
          route: 'POST /session',
          limit: 10,
          scope: 'total',
        }),
      );
    });

    it('503 + Retry-After 15 + readings and daemon log when bridge throws SystemOverloadedError', async () => {
      const bridge = fakeBridge({
        spawnImpl: async () => {
          throw Object.assign(new SystemOverloadedError('cpu_load', 2.5, 120), {
            operation: 'spawn',
            workspaceCwd: '/work/a',
            sourceSessionId: 'sess-src',
          });
        },
      });
      const daemonLog = fakeDaemonLog();
      const app = createServeApp(baseOpts, undefined, {
        bridge,
        daemonLog,
      });
      const res = await request(app)
        .post('/session')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: '/work/a' });
      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('15');
      expect(res.body).toMatchObject({
        code: 'system_overloaded',
        reason: 'cpu_load',
        loadRatio: 2.5,
        eventLoopLagP99Ms: 120,
      });
      expect(daemonLog.warn).toHaveBeenCalledWith(
        'load admission rejected',
        expect.objectContaining({
          route: 'POST /session',
          reason: 'cpu_load',
          loadRatio: 2.5,
          eventLoopLagP99Ms: 120,
          operation: 'spawn',
          workspaceCwd: '/work/a',
          sourceSessionId: 'sess-src',
        }),
      );
    });
  });
});
