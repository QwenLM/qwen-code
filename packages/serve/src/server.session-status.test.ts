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
} from './__tests__/server-test-fixture.js';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  toSessionPrInfo,
  upsertSessionPr,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { GeneratedUiStateError } from '@qwen-code/qwen-code-core/services/generated-ui-state.js';
import {
  SessionArtifactAuthorizationError,
  SessionArtifactValidationError,
  SessionNotFoundError,
  type BridgeSessionSummary,
} from './acp-session-bridge.js';
import { type ServeOptions } from './types.js';
import { createWorkspaceRegistry } from './workspace-registry.js';

describe('createServeApp', () => {
  describe('GET /workspace/:id/session-info', () => {
    let previousRuntimeDir: string | undefined;
    let runtimeDir: string;

    beforeEach(async () => {
      previousRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
      runtimeDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-serve-session-info-'),
      );
      process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    });

    afterEach(async () => {
      if (previousRuntimeDir === undefined) {
        delete process.env['QWEN_RUNTIME_DIR'];
      } else {
        process.env['QWEN_RUNTIME_DIR'] = previousRuntimeDir;
      }
      await fsp.rm(runtimeDir, { recursive: true, force: true });
    });

    async function writeStoredSession(input: {
      sessionId: string;
      cwd: string;
      timestamp: string;
      prompt: string;
      mtime: Date;
      state?: 'active' | 'archived';
    }): Promise<void> {
      const chatsDir = path.join(
        new Storage(input.cwd).getProjectDir(),
        'chats',
        ...(input.state === 'archived' ? ['archive'] : []),
      );
      await fsp.mkdir(chatsDir, { recursive: true });
      const filePath = path.join(chatsDir, `${input.sessionId}.jsonl`);
      const record = {
        uuid: `${input.sessionId}-user-1`,
        parentUuid: null,
        sessionId: input.sessionId,
        timestamp: input.timestamp,
        type: 'user',
        message: { role: 'user', parts: [{ text: input.prompt }] },
        cwd: input.cwd,
      };
      await fsp.writeFile(filePath, `${JSON.stringify(record)}\n`, 'utf8');
      await fsp.utimes(filePath, input.mtime, input.mtime);
    }

    it('returns persisted totals with disk-scan cost markers and live count', async () => {
      await writeStoredSession({
        sessionId: '550e8400-e29b-41d4-a716-446655440001',
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'active one',
        mtime: new Date('2026-05-17T12:00:00.000Z'),
      });
      await writeStoredSession({
        sessionId: '550e8400-e29b-41d4-a716-446655440002',
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:01:00.000Z',
        prompt: 'active two',
        mtime: new Date('2026-05-17T12:01:00.000Z'),
      });
      await writeStoredSession({
        sessionId: '550e8400-e29b-41d4-a716-446655440003',
        cwd: WS_BOUND,
        timestamp: '2026-05-17T11:00:00.000Z',
        prompt: 'archived one',
        mtime: new Date('2026-05-17T11:00:00.000Z'),
        state: 'archived',
      });

      const bridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: 'live-1',
            workspaceCwd: WS_BOUND,
            createdAt: '2026-05-17T12:02:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
          },
        ],
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, boundWorkspace: WS_BOUND },
      );
      const res = await request(app)
        .get(`/workspace/${encodeURIComponent(WS_BOUND)}/session-info`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        active: 2,
        archived: 1,
        total: 3,
        live: 1,
        expensive: true,
        cost: 'disk_scan',
      });
    });

    it('marks lower-bound HTTP results as truncated', async () => {
      await writeStoredSession({
        sessionId: '550e8400-e29b-41d4-a716-446655440004',
        cwd: WS_BOUND,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'readable session',
        mtime: new Date('2026-05-17T12:00:00.000Z'),
      });
      const chatsDir = path.join(
        new Storage(WS_BOUND).getProjectDir(),
        'chats',
      );
      await fsp.writeFile(
        path.join(chatsDir, '550e8400-e29b-41d4-a716-446655440005.jsonl'),
        '{not-json}\n',
        'utf8',
      );
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge: fakeBridge(), boundWorkspace: WS_BOUND },
      );

      const res = await request(app)
        .get(`/workspace/${encodeURIComponent(WS_BOUND)}/session-info`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        active: 1,
        archived: 0,
        total: 1,
        live: 0,
        expensive: true,
        cost: 'disk_scan',
        truncated: true,
      });
    });

    it('supports plural /workspaces/:workspace/session-info for non-primary workspaces', async () => {
      await writeStoredSession({
        sessionId: '550e8400-e29b-41d4-a716-446655440010',
        cwd: WS_DIFFERENT,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'only active',
        mtime: new Date('2026-05-17T12:00:00.000Z'),
      });
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'ws-primary',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: fakeBridge(),
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'ws-secondary',
          workspaceCwd: WS_DIFFERENT,
          primary: false,
          bridge: fakeBridge(),
        }),
      ]);
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { workspaceRegistry: registry },
      );
      const res = await request(app)
        .get('/workspaces/ws-secondary/session-info')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        active: 1,
        archived: 0,
        total: 1,
        live: 0,
        expensive: true,
        cost: 'disk_scan',
      });
    });

    it('omits live state for an untrusted secondary workspace', async () => {
      await writeStoredSession({
        sessionId: '550e8400-e29b-41d4-a716-446655440011',
        cwd: WS_DIFFERENT,
        timestamp: '2026-05-17T12:00:00.000Z',
        prompt: 'persisted only',
        mtime: new Date('2026-05-17T12:00:00.000Z'),
      });
      const secondaryBridge = fakeBridge({
        listImpl: () => [
          {
            sessionId: 'live-secondary',
            workspaceCwd: WS_DIFFERENT,
            createdAt: '2026-05-17T12:01:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
          },
        ],
      });
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'ws-primary',
          workspaceCwd: WS_BOUND,
          primary: true,
          bridge: fakeBridge(),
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
        { workspaceRegistry: registry },
      );

      const res = await request(app)
        .get('/workspaces/ws-secondary/session-info')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        active: 1,
        archived: 0,
        total: 1,
      });
      expect(res.body).not.toHaveProperty('live');
      expect(secondaryBridge.listCalls).toEqual([]);
    });

    it('returns zeros when the chats directory is empty', async () => {
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge: fakeBridge(), boundWorkspace: WS_BOUND },
      );
      const res = await request(app)
        .get(`/workspace/${encodeURIComponent(WS_BOUND)}/session-info`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        active: 0,
        archived: 0,
        total: 0,
        live: 0,
        expensive: true,
        cost: 'disk_scan',
      });
    });

    it('returns session_info_failed when the persisted scan fails', async () => {
      const chatsPath = path.join(
        new Storage(WS_BOUND).getProjectDir(),
        'chats',
      );
      await fsp.mkdir(path.dirname(chatsPath), { recursive: true });
      await fsp.writeFile(chatsPath, 'not a directory', 'utf8');
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge: fakeBridge(), boundWorkspace: WS_BOUND },
      );

      const res = await request(app)
        .get(`/workspace/${encodeURIComponent(WS_BOUND)}/session-info`)
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(500);
      expect(res.body).toEqual({
        error: 'Failed to read session info',
        code: 'session_info_failed',
      });
    });
  });

  describe('GET /session/:id/status', () => {
    it('enriches the live owner summary with its recorded user time', async () => {
      const summary: BridgeSessionSummary = {
        sessionId: 's-time',
        workspaceCwd: WS_BOUND,
        createdAt: '2026-05-17T12:00:00.000Z',
        updatedAt: '2026-05-17T14:00:00.000Z',
        clientCount: 1,
        hasActivePrompt: true,
      };
      const timestamp = '2026-05-17T12:30:00.000Z';
      const read = vi
        .spyOn(SessionService.prototype, 'getLastUserPromptAt')
        .mockResolvedValueOnce(timestamp);
      const bridge = fakeBridge({ summaryImpl: () => summary });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .get('/session/s-time/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ...summary, lastUserPromptAt: timestamp });
      expect(read).toHaveBeenCalledWith('s-time', 'active', {
        allowSidecarWrite: false,
      });
      expect(read.mock.instances[0]?.getProjectRoot()).toBe(WS_BOUND);

      read.mockClear();
      read.mockResolvedValueOnce(timestamp);
      const trustedApp = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, primaryWorkspaceTrusted: true },
      );
      const trustedRes = await request(trustedApp)
        .get('/session/s-time/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(trustedRes.status).toBe(200);
      expect(trustedRes.body).toEqual({
        ...summary,
        lastUserPromptAt: timestamp,
      });
      expect(read).toHaveBeenCalledWith('s-time');
      read.mockRestore();
    });

    it('still returns the summary when the transcript cannot be read', async () => {
      const summary: BridgeSessionSummary = {
        sessionId: 's-time',
        workspaceCwd: WS_BOUND,
        createdAt: '2026-05-17T12:00:00.000Z',
        clientCount: 1,
        hasActivePrompt: true,
      };
      const read = vi
        .spyOn(SessionService.prototype, 'getLastUserPromptAt')
        .mockRejectedValueOnce(new Error('transcript replaced during read'));
      const bridge = fakeBridge({ summaryImpl: () => summary });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .get('/session/s-time/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(summary);
      read.mockRestore();
    });

    it('200 with the live session summary', async () => {
      expectFixtureIntervalsReleased();
      const summary: BridgeSessionSummary = {
        sessionId: 's-1',
        workspaceCwd: WS_BOUND,
        createdAt: '2026-05-17T12:00:00.000Z',
        displayName: 'demo',
        sourceType: 'scheduled_task',
        sourceId: 'task-123',
        clientCount: 2,
        hasActivePrompt: true,
      };
      const bridge = fakeBridge({ summaryImpl: () => summary });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .get('/session/s-1/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual(summary);
      expect(bridge.summaryCalls).toEqual(['s-1']);
    });

    it('hydrates persisted PR bindings into the summary after a reload', async () => {
      // Bridge entries are re-created without prs on restart/reload; the status
      // route must hydrate the sidecar BEFORE reading the summary so the
      // session's bound PRs are reported (otherwise the change overview
      // re-lists PR-covered commits as loose). The fake models the real
      // bridge: seed applies to the returned summary and no-ops when bindings
      // already exist, so moving the seed below the summary read turns this
      // red — a recorder-only fake could not detect that ordering.
      const sessionId = 's-pr-hydrate';
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      await fsp.rm(sidecarPath, { force: true });
      await upsertSessionPr(sidecarPath, {
        number: 7,
        url: 'https://github.com/o/r/pull/7',
        source: 'create',
      });
      const liveSummary: BridgeSessionSummary = {
        sessionId,
        workspaceCwd: WS_BOUND,
        createdAt: '2026-05-17T12:00:00.000Z',
        clientCount: 1,
        hasActivePrompt: false,
      };
      const bridge = fakeBridge({ summaryImpl: () => liveSummary });
      const recordSeed = bridge.seedSessionPrs.bind(bridge);
      bridge.seedSessionPrs = (id, prs) => {
        recordSeed(id, prs);
        if (id === sessionId && !liveSummary.prs?.length) {
          liveSummary.prs = prs;
        }
      };
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      try {
        const res = await request(app)
          .get(`/session/${sessionId}/status`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(200);
        expect(bridge.seedSessionPrsCalls).toHaveLength(1);
        expect(bridge.seedSessionPrsCalls[0]?.sessionId).toBe(sessionId);
        expect(bridge.seedSessionPrsCalls[0]?.prs[0]).toMatchObject({
          number: 7,
          source: 'create',
        });
        expect(res.body.prs).toMatchObject([{ number: 7, source: 'create' }]);
        expect(res.body.prsUnreadable).toBeUndefined();
      } finally {
        await fsp.rm(sidecarPath, { force: true });
      }
    });

    it('sets prsUnreadable on GET /session/:id/status when the PR sidecar is corrupt and no live bindings exist', async () => {
      const sessionId = 's-pr-hydrate-corrupt';
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      await fsp.mkdir(path.dirname(sidecarPath), { recursive: true });
      await fsp.writeFile(sidecarPath, '{not valid json', 'utf8');
      const liveSummary: BridgeSessionSummary = {
        sessionId,
        workspaceCwd: WS_BOUND,
        createdAt: '2026-05-17T12:00:00.000Z',
        clientCount: 1,
        hasActivePrompt: false,
      };
      const bridge = fakeBridge({ summaryImpl: () => liveSummary });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      try {
        const res = await request(app)
          .get(`/session/${sessionId}/status`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(200);
        expect(res.body.prsUnreadable).toBe(true);
        expect(res.body.prs).toBeUndefined();
      } finally {
        await fsp.rm(sidecarPath, { force: true });
      }
    });

    it('omits prsUnreadable on GET /session/:id/status when live in-memory prs exist despite a corrupt sidecar', async () => {
      const sessionId = 's-pr-hydrate-corrupt-with-live';
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      await fsp.mkdir(path.dirname(sidecarPath), { recursive: true });
      await fsp.writeFile(sidecarPath, '{not valid json', 'utf8');
      const liveSummary: BridgeSessionSummary = {
        sessionId,
        workspaceCwd: WS_BOUND,
        createdAt: '2026-05-17T12:00:00.000Z',
        clientCount: 1,
        hasActivePrompt: false,
        prs: [
          {
            number: 9,
            url: 'https://github.com/o/r/pull/9',
            state: 'open',
            source: 'create',
          },
        ],
      };
      const bridge = fakeBridge({ summaryImpl: () => liveSummary });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      try {
        const res = await request(app)
          .get(`/session/${sessionId}/status`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(200);
        expect(res.body.prsUnreadable).toBeUndefined();
        expect(res.body.prs).toMatchObject([{ number: 9 }]);
      } finally {
        await fsp.rm(sidecarPath, { force: true });
      }
    });

    it('does not clobber live PR bindings when hydrating the summary', async () => {
      // A live entry that already carries bindings must keep them: the real
      // bridge's seed is a no-op then, so the sidecar (which may lag the live
      // membership) must not overwrite what the response reports.
      const sessionId = 's-pr-hydrate-live';
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      await fsp.rm(sidecarPath, { force: true });
      await upsertSessionPr(sidecarPath, {
        number: 7,
        url: 'https://github.com/o/r/pull/7',
        source: 'create',
      });
      const livePrs = [
        { number: 9, url: 'https://github.com/o/r/pull/9', source: 'create' },
      ];
      const liveSummary: BridgeSessionSummary = {
        sessionId,
        workspaceCwd: WS_BOUND,
        createdAt: '2026-05-17T12:00:00.000Z',
        clientCount: 1,
        hasActivePrompt: false,
        prs: livePrs,
      };
      const bridge = fakeBridge({ summaryImpl: () => liveSummary });
      const recordSeed = bridge.seedSessionPrs.bind(bridge);
      bridge.seedSessionPrs = (id, prs) => {
        recordSeed(id, prs);
        if (id === sessionId && !liveSummary.prs?.length) {
          liveSummary.prs = prs;
        }
      };
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      try {
        const res = await request(app)
          .get(`/session/${sessionId}/status`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(200);
        expect(res.body.prs).toMatchObject([{ number: 9, source: 'create' }]);
      } finally {
        await fsp.rm(sidecarPath, { force: true });
      }
    });

    it('still serves the summary with prsUnreadable:true when the hydration sidecar is unreadable', async () => {
      // readSessionPrsDetailed rethrows non-ENOENT I/O errors (a directory at
      // the sidecar path is EISDIR); the status route's hydration catch must
      // omit the bindings and set prsUnreadable:true, not fail the summary read.
      const sessionId = 's-pr-hydrate-unreadable';
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      await fsp.rm(sidecarPath, { force: true });
      await fsp.mkdir(sidecarPath, { recursive: true });
      const liveSummary: BridgeSessionSummary = {
        sessionId,
        workspaceCwd: WS_BOUND,
        createdAt: '2026-05-17T12:00:00.000Z',
        clientCount: 1,
        hasActivePrompt: false,
      };
      const bridge = fakeBridge({ summaryImpl: () => liveSummary });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      try {
        const res = await request(app)
          .get(`/session/${sessionId}/status`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(200);
        expect(res.body.sessionId).toBe(sessionId);
        expect(res.body.prs).toBeUndefined();
        expect(res.body.prsUnreadable).toBe(true);
        expect(bridge.seedSessionPrsCalls).toHaveLength(0);
      } finally {
        await fsp.rm(sidecarPath, { recursive: true, force: true });
      }
    });

    it('hydrates valid bindings and writes a live daemonLog warning when a derived PR snapshot is malformed without QWEN_DEBUG_LOG_FILE', async () => {
      const sessionId = 's-pr-hydrate-dropped-snapshot';
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      const logDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-daemon-pr-drop-log-'),
      );
      const prevDebugLogFile = process.env['QWEN_DEBUG_LOG_FILE'];
      delete process.env['QWEN_DEBUG_LOG_FILE'];
      // The documented opt-out yields a stderr-only logger with no log path;
      // this test reads the file, so it must not inherit that setting.
      const prevDaemonLogFile = process.env['QWEN_DAEMON_LOG_FILE'];
      delete process.env['QWEN_DAEMON_LOG_FILE'];
      await fsp.mkdir(path.dirname(sidecarPath), { recursive: true });
      await fsp.writeFile(
        sidecarPath,
        JSON.stringify({
          prs: [
            {
              number: 19134,
              url: 'https://github.com/QwenLM/qwen-code/pull/19134',
              createdAt: '2026-12-03T22:06:28.323Z',
              state: 'open',
              source: 'create',
              issues: [19110],
            },
          ],
        }),
        'utf-8',
      );
      const { initDaemonLogger } = await import('./daemon-logger.js');
      const daemonLog = await initDaemonLogger({
        boundWorkspace: WS_BOUND,
        baseDir: logDir,
        runId: 'pr-drop-test',
        pid: process.pid,
      });
      const liveSummary: BridgeSessionSummary = {
        sessionId,
        workspaceCwd: WS_BOUND,
        createdAt: '2026-05-17T12:00:00.000Z',
        clientCount: 1,
        hasActivePrompt: false,
      };
      const bridge = fakeBridge({ summaryImpl: () => liveSummary });
      const recordSeed = bridge.seedSessionPrs.bind(bridge);
      bridge.seedSessionPrs = (id, prs) => {
        recordSeed(id, prs);
        if (id === sessionId && !liveSummary.prs?.length) {
          // Use the production projection itself, so this test cannot
          // manufacture the absence it asserts.
          liveSummary.prs = prs.map(toSessionPrInfo);
        }
      };
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge, daemonLog },
      );
      try {
        const res = await request(app)
          .get(`/session/${sessionId}/status`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(200);
        expect(res.body.prsUnreadable).toBeUndefined();
        // `toSessionPrInfo` publishes neither createdAt nor the bookkeeping
        // marker, so the expected body carries only wire fields.
        expect(res.body.prs).toEqual([
          {
            number: 19134,
            url: 'https://github.com/QwenLM/qwen-code/pull/19134',
            state: 'open',
            source: 'create',
          },
        ]);
        expect(JSON.stringify(res.body)).not.toContain('issuesDropped');
        // Repeat the identical status read against the unchanged sidecar:
        // dedupe must keep the daemon log to a single WARN line.
        const second = await request(app)
          .get(`/session/${sessionId}/status`)
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(second.status).toBe(200);
        await daemonLog.flush();
        const logPath = daemonLog.getLogPath();
        expect(logPath.length).toBeGreaterThan(0);
        const logText = await fsp.readFile(logPath, 'utf-8');
        const matchingLines = logText
          .split('\n')
          .filter((line) =>
            line.includes('session PR sidecar dropped malformed field'),
          );
        expect(matchingLines).toHaveLength(1);
        expect(matchingLines[0]).toContain(sessionId);
        expect(matchingLines[0]).toContain('#19134 (issues)');
      } finally {
        await daemonLog.close();
        if (prevDebugLogFile === undefined) {
          delete process.env['QWEN_DEBUG_LOG_FILE'];
        } else {
          process.env['QWEN_DEBUG_LOG_FILE'] = prevDebugLogFile;
        }
        if (prevDaemonLogFile === undefined) {
          delete process.env['QWEN_DAEMON_LOG_FILE'];
        } else {
          process.env['QWEN_DAEMON_LOG_FILE'] = prevDaemonLogFile;
        }
        await fsp.rm(sidecarPath, { force: true });
        await fsp.rm(logDir, { recursive: true, force: true });
      }
    });

    it('routes the bindings scan dropped-snapshot warning through the app daemon log', async () => {
      // Drives the real app so the wiring from createServeApp into the
      // bindings route is load-bearing: a unit harness that hands `daemonLog`
      // straight to registerSessionPrBindingsRoutes cannot catch a missing
      // forward.
      // The bindings scan enumerates chats-dir files, which only accepts
      // UUID-shaped sidecar names.
      const sessionId = '00000000-0000-4000-8000-000000000197';
      const service = new SessionService(WS_BOUND);
      const sidecarPath = service.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      const logDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-daemon-pr-bindings-log-'),
      );
      const prevDebugLogFile = process.env['QWEN_DEBUG_LOG_FILE'];
      delete process.env['QWEN_DEBUG_LOG_FILE'];
      const prevDaemonLogFile = process.env['QWEN_DAEMON_LOG_FILE'];
      delete process.env['QWEN_DAEMON_LOG_FILE'];
      await fsp.mkdir(path.dirname(sidecarPath), { recursive: true });
      const transcriptPath = path.join(
        path.dirname(sidecarPath),
        `${sessionId}.jsonl`,
      );
      await fsp.writeFile(
        transcriptPath,
        `${JSON.stringify({
          uuid: `${sessionId}-user-1`,
          parentUuid: null,
          sessionId,
          timestamp: '2026-12-03T22:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hello' }] },
          cwd: WS_BOUND,
        })}\n`,
        'utf-8',
      );
      await fsp.writeFile(
        sidecarPath,
        JSON.stringify({
          prs: [
            {
              number: 19134,
              url: 'https://github.com/QwenLM/qwen-code/pull/19134',
              createdAt: '2026-12-03T22:06:28.323Z',
              state: 'open',
              issues: [19110],
            },
          ],
        }),
        'utf-8',
      );
      const { initDaemonLogger } = await import('./daemon-logger.js');
      const daemonLog = await initDaemonLogger({
        boundWorkspace: WS_BOUND,
        baseDir: logDir,
        runId: 'pr-bindings-drop-test',
        pid: process.pid,
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge: fakeBridge(), daemonLog },
      );
      try {
        const res = await request(app)
          .get('/sessions/pr-bindings')
          .set('Host', `127.0.0.1:${baseOpts.port}`);
        expect(res.status).toBe(200);
        const row = (
          res.body as {
            bindings: Array<{
              sessionId: string;
              prs: Array<{ number: number }>;
            }>;
          }
        ).bindings.find((entry) => entry.sessionId === sessionId);
        expect(row?.prs[0]?.number).toBe(19134);
        await daemonLog.flush();
        const bindingsLogPath = daemonLog.getLogPath();
        expect(bindingsLogPath.length).toBeGreaterThan(0);
        const logText = await fsp.readFile(bindingsLogPath, 'utf-8');
        const matchingLines = logText
          .split('\n')
          .filter((line) =>
            line.includes('session PR sidecar dropped malformed field'),
          );
        expect(matchingLines).toHaveLength(1);
        expect(matchingLines[0]).toContain(sessionId);
        expect(matchingLines[0]).toContain('#19134 (issues)');
      } finally {
        await daemonLog.close();
        if (prevDebugLogFile === undefined) {
          delete process.env['QWEN_DEBUG_LOG_FILE'];
        } else {
          process.env['QWEN_DEBUG_LOG_FILE'] = prevDebugLogFile;
        }
        if (prevDaemonLogFile === undefined) {
          delete process.env['QWEN_DAEMON_LOG_FILE'];
        } else {
          process.env['QWEN_DAEMON_LOG_FILE'] = prevDaemonLogFile;
        }
        await fsp.rm(sidecarPath, { force: true });
        await fsp.rm(transcriptPath, { force: true });
        await fsp.rm(logDir, { recursive: true, force: true });
      }
    });

    it('200 omits displayName when the live session has none', async () => {
      const summary: BridgeSessionSummary = {
        sessionId: 's-2',
        workspaceCwd: WS_BOUND,
        createdAt: '2026-05-17T12:00:00.000Z',
        clientCount: 0,
        hasActivePrompt: false,
      };
      const bridge = fakeBridge({ summaryImpl: () => summary });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .get('/session/s-2/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect('displayName' in res.body).toBe(false);
      expect('updatedAt' in res.body).toBe(false);
    });

    it('200 passes the activity watermark through verbatim', async () => {
      // The route returns the bridge summary as-is. A response projection or
      // field whitelist added later would drop the documented watermark from
      // this surface with every other status test still green.
      const summary: BridgeSessionSummary = {
        sessionId: 's-updated',
        workspaceCwd: WS_BOUND,
        createdAt: '2026-05-17T12:00:00.000Z',
        updatedAt: '2026-05-17T12:00:09.000Z',
        clientCount: 1,
        hasActivePrompt: false,
      };
      const bridge = fakeBridge({ summaryImpl: () => summary });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .get('/session/s-updated/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual(summary);
      expect(res.body.updatedAt).toBe('2026-05-17T12:00:09.000Z');
    });

    it('200 includes pending interaction details for a single session', async () => {
      const summary: BridgeSessionSummary = {
        sessionId: 's-pending',
        workspaceCwd: WS_BOUND,
        createdAt: '2026-05-17T12:00:00.000Z',
        clientCount: 1,
        hasActivePrompt: true,
        isWaitingForUserQuestion: true,
        pendingInteractionCount: 1,
        pendingInteractions: [
          {
            requestId: 'question-1',
            kind: 'user_question',
            createdAt: '2026-05-17T12:00:01.000Z',
            title: 'Choose a direction',
            questions: [{ question: 'Which path?' }],
            options: [{ optionId: 'answer', label: 'Answer' }],
          },
        ],
      };
      const bridge = fakeBridge({ summaryImpl: () => summary });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .get('/session/s-pending/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(200);
      expect(res.body.pendingInteractions).toEqual(summary.pendingInteractions);
      expect(res.body.pendingInteractionCount).toBe(1);
    });

    it('404 when the session id is unknown to the daemon', async () => {
      // fakeBridge's default getSessionSummary throws SessionNotFoundError.
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .get('/session/ghost/status')
        .set('Host', `127.0.0.1:${baseOpts.port}`);

      expect(res.status).toBe(404);
      expect(res.body.sessionId).toBe('ghost');
      expect(bridge.summaryCalls).toEqual(['ghost']);
    });
  });

  describe('session artifact routes', () => {
    const tokenOpts: ServeOptions = { ...baseOpts, token: 'secret' };
    const auth = (req: request.Test): request.Test =>
      req
        .set('Host', `127.0.0.1:${tokenOpts.port}`)
        .set('Authorization', 'Bearer secret');

    it('GET /session/:id/artifacts returns the bridge snapshot', async () => {
      const bridge = fakeBridge({
        getSessionArtifactsImpl: async (sessionId) => ({
          v: 1,
          sessionId,
          artifacts: [
            {
              id: 'artifact-1',
              kind: 'link',
              storage: 'external_url',
              source: 'tool',
              status: 'available',
              title: 'Lineage',
              url: 'https://example.com/lineage',
              clientRetained: false,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          generatedAt: '2026-01-01T00:00:00.000Z',
          limits: { maxArtifacts: 200 },
        }),
      });
      const app = createServeApp(tokenOpts, undefined, { bridge });

      const res = await auth(
        request(app).get('/session/session-A/artifacts'),
      ).set('X-Qwen-Client-Id', 'client-1');

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        v: 1,
        sessionId: 'session-A',
        artifacts: [{ id: 'artifact-1', title: 'Lineage' }],
      });
      expect(bridge.sessionArtifactsCalls).toEqual([
        { sessionId: 'session-A', context: { clientId: 'client-1' } },
      ]);
    });

    it('GET /session/:id/artifacts allows missing client id', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });

      const res = await auth(request(app).get('/session/session-A/artifacts'));

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        v: 1,
        sessionId: 'session-A',
        artifacts: [],
      });
      expect(bridge.sessionArtifactsCalls).toEqual([
        { sessionId: 'session-A' },
      ]);
    });

    it('GET /session/:id/artifacts returns 404 for an unknown session', async () => {
      expectFixtureIntervalsReleased();
      const bridge = fakeBridge({
        getSessionArtifactsImpl: async (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      });
      const app = createServeApp(tokenOpts, undefined, { bridge });

      const res = await auth(request(app).get('/session/ghost/artifacts')).set(
        'X-Qwen-Client-Id',
        'client-1',
      );

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({
        code: 'session_not_found',
        sessionId: 'ghost',
      });
      expect(bridge.sessionArtifactsCalls).toEqual([
        { sessionId: 'ghost', context: { clientId: 'client-1' } },
      ]);
    });

    it('POST /session/:id/artifacts fails closed for a non-trusted embed', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(nonTrustedEmbedOpts, undefined, { bridge });

      const res = await request(app)
        .post('/session/session-A/artifacts')
        .set('Host', `0.0.0.0:${baseOpts.port}`)
        .send({ title: 'Lineage', url: 'https://example.com/lineage' });

      expect(res.status).toBe(401);
      expect(res.body.code).toBe('token_required');
      expect(bridge.addSessionArtifactCalls).toHaveLength(0);
    });

    it('session sources route reads and mutations to the owner with client identity', async () => {
      const bridge = fakeBridge();
      const list = vi.spyOn(bridge, 'getSessionSources');
      const upsert = vi.spyOn(bridge, 'upsertSessionSource');
      const remove = vi.spyOn(bridge, 'removeSessionSource');
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const input = {
        title: 'Requirements',
        locator: { type: 'url', url: 'https://example.com/#part' },
      };
      const get = await auth(request(app).get('/session/session-A/sources'));
      expect(get.status).toBe(200);
      expect(get.body).toEqual({ revision: 0, sources: [] });
      expect(list).toHaveBeenCalledWith('session-A', undefined);
      const post = await auth(request(app).post('/session/session-A/sources'))
        .set('X-Qwen-Client-Id', 'client-1')
        .send(input);
      expect(post.status).toBe(200);
      expect(upsert).toHaveBeenCalledWith('session-A', input, {
        clientId: 'client-1',
      });
      const deleted = await auth(
        request(app).delete('/session/session-A/sources/source-1'),
      ).set('X-Qwen-Client-Id', 'client-1');
      expect(deleted.body).toEqual({ revision: 1, removed: false });
      expect(remove).toHaveBeenCalledWith('session-A', 'source-1', {
        clientId: 'client-1',
      });
    });

    it('serves both source views at the same revision and only accepts external session registrations', async () => {
      const bridge = fakeBridge();
      const source = {
        kind: 'session',
        id: 'one',
        title: 'Review',
        locator: {
          type: 'session',
          scope: 'external',
          targetKey: 'review',
          sessionId: 'child',
        },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      } as const;
      const ordinary = {
        ...source,
        id: 'two',
        kind: 'link',
        locator: { type: 'url', url: 'https://example.org/' },
      } as const;
      const result = { revision: 7, sources: [source, ordinary] };
      vi.spyOn(bridge, 'getSessionSources').mockResolvedValue(result);
      const upsert = vi.spyOn(bridge, 'upsertSessionSource');
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const path = '/session/session-A/sources';
      const list = (query = '') => auth(request(app).get(path + query));
      const post = (scope: string) =>
        auth(request(app).post(path))
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ title: source.title, locator: { ...source.locator, scope } });
      expect((await list('?includeSessions=true')).body).toEqual(result);
      expect((await list()).body).toEqual({ revision: 7, sources: [ordinary] });
      expect((await post('external')).status).toBe(200);
      expect((await post('local')).status).toBe(400);
      expect((await post('remote')).status).toBe(400);
      vi.stubEnv('QWEN_DISABLE_SESSION_SOURCE_SESSIONS', '1');
      try {
        expect((await list('?includeSessions=true')).body).toEqual({
          revision: 7,
          sources: [ordinary],
        });
        expect((await post('external')).status).toBe(400);
        expect(
          (await auth(request(app).get('/capabilities'))).body.features,
        ).not.toContain('session_source_sessions');
      } finally {
        vi.unstubAllEnvs();
      }
      expect(upsert).toHaveBeenCalledOnce();
    });

    it('session sources mutations require a bound client before forwarding', async () => {
      const bridge = fakeBridge();
      const upsert = vi.spyOn(bridge, 'upsertSessionSource');
      const remove = vi.spyOn(bridge, 'removeSessionSource');
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const post = await auth(
        request(app).post('/session/session-A/sources'),
      ).send({ title: 'Test' });
      const deleted = await auth(
        request(app).delete('/session/session-A/sources/source-1'),
      );
      expect(post.status).toBe(403);
      expect(deleted.status).toBe(403);
      expect(upsert).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    });

    it.each([
      ['invalid_source', 400],
      ['source_limit_reached', 409],
      ['source_persistence_unavailable', 503],
      ['source_attachment_not_found', 404],
    ])(
      'session sources maps %s without acknowledging a mutation',
      async (errorKind, status) => {
        const bridge = fakeBridge();
        vi.spyOn(bridge, 'upsertSessionSource').mockRejectedValue(
          Object.assign(new Error('Source operation failed'), {
            data: { errorKind },
          }),
        );
        const app = createServeApp(tokenOpts, undefined, { bridge });
        const result = await auth(
          request(app).post('/session/session-A/sources'),
        )
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ title: 'Test' });
        expect(result.status).toBe(status);
        expect(result.body.code).toBe(errorKind);
      },
    );

    it('MCP App tools require a client id, validate input, and forward to the session bridge', async () => {
      const bridge = fakeBridge();
      const call = vi.spyOn(bridge, 'callMcpAppTool');
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const input = {
        serverName: 'tableau',
        resourceUri: 'ui://app',
        name: 'get-embed-token',
        arguments: {},
      };
      const missing = await auth(
        request(app).post('/session/session-A/mcp-app/tools/call'),
      ).send(input);
      expect(missing.status).toBe(403);
      const malformed = await auth(
        request(app).post('/session/session-A/mcp-app/tools/call'),
      )
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ ...input, arguments: [] });
      expect(malformed.status).toBe(400);
      expect(call).not.toHaveBeenCalled();
      const result = await auth(
        request(app).post('/session/session-A/mcp-app/tools/call'),
      )
        .set('X-Qwen-Client-Id', 'client-1')
        .send(input);
      expect(result.status).toBe(200);
      expect(call).toHaveBeenCalledWith(
        'session-A',
        input,
        expect.any(AbortSignal),
        { clientId: 'client-1' },
      );
    });

    it('Generated UI state requires a bound client and a minted card id, and forwards to the session owner', async () => {
      const bridge = fakeBridge();
      const get = vi.spyOn(bridge, 'getGeneratedUiState');
      const set = vi.spyOn(bridge, 'setGeneratedUiState');
      const app = createServeApp(tokenOpts, undefined, { bridge });
      const card = 'gc_aaaaaaaaaaaaaaaaaaaaaa';
      const url = `/session/session-A/generated-ui/state/${card}`;
      expect((await auth(request(app).get(url))).status).toBe(403);
      expect(
        (await auth(request(app).put(url)).send({ baseRevision: 0, value: 1 }))
          .status,
      ).toBe(403);
      const badCard = await auth(
        request(app).get('/session/session-A/generated-ui/state/card-1'),
      ).set('X-Qwen-Client-Id', 'client-1');
      expect(badCard.status).toBe(400);
      expect(badCard.body.code).toBe('invalid_card_id');
      for (const body of [
        { value: 1 },
        { baseRevision: -1, value: 1 },
        { baseRevision: 0 },
      ]) {
        const invalid = await auth(request(app).put(url))
          .set('X-Qwen-Client-Id', 'client-1')
          .send(body);
        expect(invalid.status).toBe(400);
        expect(invalid.body.code).toBe('invalid_state');
      }
      expect(get).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();

      const read = await auth(request(app).get(url)).set(
        'X-Qwen-Client-Id',
        'client-1',
      );
      expect(read.status).toBe(200);
      expect(read.body).toEqual({ cardId: card, revision: 0, value: null });
      expect(get).toHaveBeenCalledWith('session-A', card, {
        clientId: 'client-1',
      });
      const saved = await auth(request(app).put(url))
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ baseRevision: 0, value: { items: [] } });
      expect(saved.status).toBe(200);
      expect(saved.body).toEqual({
        outcome: 'saved',
        cardId: card,
        revision: 1,
      });
      expect(set).toHaveBeenCalledWith(
        'session-A',
        card,
        { baseRevision: 0, value: { items: [] } },
        { clientId: 'client-1' },
      );
    });

    it.each([
      [{ outcome: 'stale', revision: 2, value: 'theirs' }, 409],
      [{ outcome: 'too_large', limitBytes: 16384 }, 413],
    ])(
      'Generated UI state reports a %o write with its status',
      async (result, status) => {
        const bridge = fakeBridge();
        const card = 'gc_aaaaaaaaaaaaaaaaaaaaaa';
        vi.spyOn(bridge, 'setGeneratedUiState').mockResolvedValue({
          cardId: card,
          ...result,
        } as never);
        const app = createServeApp(tokenOpts, undefined, { bridge });
        const res = await auth(
          request(app).put(`/session/session-A/generated-ui/state/${card}`),
        )
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ baseRevision: 1, value: 'mine' });
        expect(res.status).toBe(status);
        expect(res.body).toEqual({ cardId: card, ...result });
      },
    );

    it.each([
      ['state_unavailable', 503],
      ['state_card_limit', 409],
      ['invalid_state', 400],
    ] as const)(
      'Generated UI state maps %s and never reports a save',
      async (code, status) => {
        const bridge = fakeBridge();
        vi.spyOn(bridge, 'setGeneratedUiState').mockRejectedValue(
          new GeneratedUiStateError(code, 'View state operation failed'),
        );
        const app = createServeApp(tokenOpts, undefined, { bridge });
        const res = await auth(
          request(app).put(
            '/session/session-A/generated-ui/state/gc_aaaaaaaaaaaaaaaaaaaaaa',
          ),
        )
          .set('X-Qwen-Client-Id', 'client-1')
          .send({ baseRevision: 0, value: 1 });
        expect(res.status).toBe(status);
        expect(res.body).toEqual({
          error: 'View state operation failed',
          code,
        });
      },
    );

    it('POST /session/:id/artifacts requires a client id', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });

      const res = await auth(
        request(app).post('/session/session-A/artifacts'),
      ).send({ title: 'Lineage', url: 'https://example.com/lineage' });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('client_id_required');
      expect(bridge.addSessionArtifactCalls).toEqual([]);
    });

    it('POST /session/:id/artifacts forwards body and client context', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });

      const res = await auth(request(app).post('/session/session-A/artifacts'))
        .set('X-Qwen-Client-Id', 'client-1')
        .send({
          title: 'Lineage',
          url: 'https://example.com/lineage',
          retention: 'ephemeral',
          clientRetained: false,
        });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        v: 1,
        sessionId: 'session-A',
        changes: [
          {
            action: 'created',
            artifact: { title: 'Lineage', clientId: 'client-1' },
          },
        ],
      });
      expect(bridge.addSessionArtifactCalls).toEqual([
        {
          sessionId: 'session-A',
          artifact: {
            title: 'Lineage',
            url: 'https://example.com/lineage',
            retention: 'ephemeral',
            clientRetained: false,
          },
          context: { clientId: 'client-1' },
        },
      ]);
    });

    it('POST /session/:id/artifacts maps artifact validation errors', async () => {
      const bridge = fakeBridge({
        addSessionArtifactImpl: async () => {
          throw new SessionArtifactValidationError(
            'url scheme is not allowed',
            'url',
          );
        },
      });
      const app = createServeApp(tokenOpts, undefined, { bridge });

      const res = await auth(request(app).post('/session/session-A/artifacts'))
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ title: 'Bad link', url: 'javascript:alert(1)' });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        v: 1,
        error: {
          code: 'VALIDATION_FAILED',
          message: 'url scheme is not allowed',
          field: 'url',
        },
      });
    });

    it('DELETE /session/:id/artifacts/:artifactId fails closed for a non-trusted embed', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(nonTrustedEmbedOpts, undefined, { bridge });

      const res = await request(app)
        .delete('/session/session-A/artifacts/artifact-1')
        .set('Host', `0.0.0.0:${baseOpts.port}`);

      expect(res.status).toBe(401);
      expect(res.body.code).toBe('token_required');
      expect(bridge.removeSessionArtifactCalls).toHaveLength(0);
    });

    it('DELETE /session/:id/artifacts/:artifactId requires a client id', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });

      const res = await auth(
        request(app).delete('/session/session-A/artifacts/artifact-1'),
      );

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('client_id_required');
      expect(bridge.removeSessionArtifactCalls).toEqual([]);
    });

    it('DELETE /session/:id/artifacts/:artifactId is idempotent for missing artifacts', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });

      const res = await auth(
        request(app).delete('/session/session-A/artifacts/missing'),
      ).set('X-Qwen-Client-Id', 'client-1');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        v: 1,
        sessionId: 'session-A',
        changes: [],
      });
      expect(bridge.removeSessionArtifactCalls).toEqual([
        {
          sessionId: 'session-A',
          artifactId: 'missing',
          context: { clientId: 'client-1' },
        },
      ]);
    });

    it('DELETE /session/:id/artifacts/:artifactId forwards client context', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(tokenOpts, undefined, { bridge });

      const res = await auth(
        request(app).delete('/session/session-A/artifacts/artifact-1'),
      ).set('X-Qwen-Client-Id', 'client-1');

      expect(res.status).toBe(200);
      expect(bridge.removeSessionArtifactCalls).toEqual([
        {
          sessionId: 'session-A',
          artifactId: 'artifact-1',
          context: { clientId: 'client-1' },
        },
      ]);
    });

    it('DELETE /session/:id/artifacts/:artifactId maps artifact authorization errors', async () => {
      const bridge = fakeBridge({
        removeSessionArtifactImpl: async () => {
          throw new SessionArtifactAuthorizationError(
            'session-A',
            'artifact-1',
            'client-a',
            'client-b',
          );
        },
      });
      const app = createServeApp(tokenOpts, undefined, { bridge });

      const res = await auth(
        request(app).delete('/session/session-A/artifacts/artifact-1'),
      ).set('X-Qwen-Client-Id', 'client-b');

      expect(res.status).toBe(403);
      expect(res.body).toEqual({
        error: 'artifact artifact-1 is owned by a different client',
        code: 'session_artifact_forbidden',
        sessionId: 'session-A',
        artifactId: 'artifact-1',
      });
    });
  });
});
