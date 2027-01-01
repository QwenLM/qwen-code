/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeDaemonLog,
  deferred,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  baseOpts,
  WS_BOUND,
  WS_DIFFERENT,
} from './__tests__/server-test-fixture.js';
import { realpathSync, promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { SessionIdCaseConflictError } from '@qwen-code/qwen-code-core/services/session-errors.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  MAX_WORKSPACE_PATH_LENGTH,
  RestoreInProgressError,
  BridgeChannelQuarantinedError,
  SessionRestoreTimeoutError,
  SessionLimitExceededError,
  SessionNotFoundError,
  WorkspaceMismatchError,
  type AcpSessionBridge,
} from './acp-session-bridge.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
} from './workspace-registry.js';
import {
  createVirtualSubagentSessionId,
  VirtualSubagentSessions,
} from './virtual-subagent-sessions.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';

describe('createServeApp', () => {
  describe('POST /session/:id/load and /resume', () => {
    it('gzip-compresses large load responses when the client negotiates it (#6181)', async () => {
      // Transcript-shaped replay: highly repetitive JSON past the 1 KiB
      // compression threshold, like a real multi-megabyte session load.
      const compactedReplay = Array.from({ length: 200 }, (_, i) => ({
        id: i + 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'gzip-large',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'assistant message chunk with repeated transcript prose '.repeat(
                4,
              ),
            },
          },
        },
      }));
      const bridge = fakeBridge({
        loadImpl: async (req) => ({
          sessionId: req.sessionId,
          workspaceCwd: req.workspaceCwd,
          attached: false,
          clientId: req.clientId ?? 'client-load',
          state: {},
          hasActivePrompt: false,
          compactedReplay,
        }),
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      // `Accept-Encoding: identity` is set explicitly: superagent injects a
      // default `Accept-Encoding: gzip, deflate` when the header is absent,
      // which would negotiate compression on the "uncompressed" control
      // request.
      const identityRes = await request(app)
        .post('/session/gzip-large/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Accept-Encoding', 'identity')
        .send({});
      expect(identityRes.status).toBe(200);
      expect(identityRes.headers['content-encoding']).toBeUndefined();
      const identityBytes = Buffer.byteLength(JSON.stringify(identityRes.body));

      const gzipRes = await request(app)
        .post('/session/gzip-large/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .set('Accept-Encoding', 'gzip, deflate, br')
        .send({})
        .buffer(true)
        .parse((response, callback) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () => callback(null, Buffer.concat(chunks)));
        });
      expect(gzipRes.status).toBe(200);
      expect(gzipRes.headers['content-encoding']).toBe('gzip');
      expect(String(gzipRes.headers['vary']).toLowerCase()).toContain(
        'accept-encoding',
      );
      // superagent transparently inflates the gzip layer before the parse
      // callback runs, so res.body is the decoded JSON bytes; the wire size
      // is carried by the rewritten Content-Length header.
      expect(gzipRes.body.byteLength).toBe(identityBytes);
      expect(Number(gzipRes.headers['content-length'])).toBeLessThan(
        identityBytes / 2,
      );
      expect(JSON.parse(gzipRes.body.toString('utf8'))).toEqual(
        identityRes.body,
      );
    });

    it('reports resume as unsupported for virtual subagent sessions', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const sessionId = createVirtualSubagentSessionId('parent-1', 'agent-1');

      const res = await request(app)
        .post(`/session/${sessionId}/resume`)
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        error: 'Virtual subagent sessions do not support resume',
        code: 'unsupported_action',
        sessionId,
      });
      expect(bridge.resumeCalls).toEqual([]);
    });

    it('redacts skill bodies from virtual subagent load replay (#9234)', async () => {
      const bridge = fakeBridge({
        summaryImpl: (sessionId) => ({
          sessionId,
          workspaceCwd: WS_BOUND,
          createdAt: '2026-05-17T12:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
        }),
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const sessionId = createVirtualSubagentSessionId('parent-1', 'agent-1');
      const commandsEvent = {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'parent-1',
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
      };
      const loadSpy = vi
        .spyOn(VirtualSubagentSessions.prototype, 'load')
        .mockResolvedValue({
          sessionId,
          workspaceCwd: WS_BOUND,
          attached: true,
          clientId: 'client-v',
          state: {},
          compactedReplay: [commandsEvent],
          liveJournal: [],
        });

      try {
        const res = await request(app)
          .post(`/session/${sessionId}/load`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({});

        expect(res.status).toBe(200);
        const replay = res.body.compactedReplay as Array<{
          data: { update: Record<string, unknown> };
        }>;
        const meta = replay[0]!.data.update['_meta'] as Record<string, unknown>;
        expect(meta['availableSkills']).toEqual(['bugfix']);
        expect(meta).not.toHaveProperty('availableSkillDetails');
        expect(JSON.stringify(res.body)).not.toContain('x'.repeat(64));
      } finally {
        loadSpy.mockRestore();
      }
    });

    it('passes the requested initial history page size to load', async () => {
      const bridge = fakeBridge();
      const ackRecoveredShells = vi.fn(async () => {});
      Object.assign(bridge, { ackRecoveredShells });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/session/persisted-page/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ historyPageSize: 100 });

      expect(res.status).toBe(200);
      expect(bridge.loadCalls).toEqual([
        {
          sessionId: 'persisted-page',
          workspaceCwd: WS_BOUND,
          historyReplay: 'response',
          deferShellAck: true,
          historyPageSize: 100,
        },
      ]);
      await vi.waitFor(() =>
        expect(ackRecoveredShells).toHaveBeenCalledWith('persisted-page'),
      );
    });

    it('passes the requested live replay mode to load', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/session/persisted-summary/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ liveReplayMode: 'summary' });

      expect(res.status).toBe(200);
      expect(bridge.loadCalls).toEqual([
        {
          sessionId: 'persisted-summary',
          workspaceCwd: WS_BOUND,
          historyReplay: 'response',
          deferShellAck: true,
          liveReplayMode: 'summary',
        },
      ]);
    });

    it('rejects an invalid live replay mode', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/session/persisted-invalid/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ liveReplayMode: 'compact' });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_live_replay_mode');
      expect(bridge.loadCalls).toEqual([]);
    });

    it('ignores an invalid live replay mode on resume', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/session/persisted-invalid/resume')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ liveReplayMode: 'compact' });

      // Resume restores the full journal, so the load-only field is neither
      // validated nor forwarded — the OpenAPI resume schema does not declare
      // it (#12146).
      expect(res.status).toBe(200);
      expect(bridge.resumeCalls).toEqual([
        {
          sessionId: 'persisted-invalid',
          workspaceCwd: WS_BOUND,
        },
      ]);
    });

    it('does not forward a valid live replay mode to resume', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/session/persisted-summary-resume/resume')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ liveReplayMode: 'summary' });

      expect(res.status).toBe(200);
      // Resume always restores with the full journal; the load-only field
      // is ignored and never forwarded to the bridge.
      expect(bridge.resumeCalls).toEqual([
        {
          sessionId: 'persisted-summary-resume',
          workspaceCwd: WS_BOUND,
        },
      ]);
    });

    it('does not restore through a closed runtime generation', async () => {
      const generationGuard = createWorkspaceGenerationGuard();
      generationGuard.close();
      const bridge = fakeBridge();
      const runtime = makeWorkspaceRuntimeForTest({
        workspaceId: 'restore-primary',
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
        .post('/session/persisted-closed/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});

      expect(res.status).toBe(503);
      expect(res.body.code).toBe('workspace_runtime_unavailable');
      expect(bridge.loadCalls).toEqual([]);
    });

    it('falls back to bound workspace and uses the route session id', async () => {
      for (const action of ['load', 'resume'] as const) {
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );
        const res = await request(app)
          .post(`/session/persisted-1/${action}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sessionId: 'spoofed-body-id' });

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          sessionId: 'persisted-1',
          workspaceCwd: WS_BOUND,
          attached: false,
          clientId: action === 'load' ? 'client-load' : 'client-resume',
          state: {},
          hasActivePrompt: false,
        });
        const calls = action === 'load' ? bridge.loadCalls : bridge.resumeCalls;
        expect(calls).toEqual([
          {
            sessionId: 'persisted-1',
            workspaceCwd: WS_BOUND,
            ...(action === 'load'
              ? { historyReplay: 'response', deferShellAck: true }
              : {}),
          },
        ]);
      }
    });

    it.each(['load', 'resume'] as const)(
      'restores legacy reserved-source transcripts on ordinary workspace runtimes (%s)',
      async (action) => {
        const bridge = fakeBridge();
        const readCreationMetadata = vi
          .spyOn(SessionService.prototype, 'readCreationMetadata')
          .mockResolvedValue({ sourceType: 'standalone' });
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        try {
          const res = await request(app)
            .post(`/session/explicit-standalone/${action}`)
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({});

          // Create-side admission already blocks new reserved-source
          // transcripts, so one found on an ordinary store predates the
          // gate and stays loadable; only the internal Conversations
          // runtime hides it.
          expect(res.status).toBe(200);
          const calls =
            action === 'load' ? bridge.loadCalls : bridge.resumeCalls;
          expect(calls).toHaveLength(1);
          expect(calls[0]).not.toHaveProperty('sourceType');
          expect(calls[0]).not.toHaveProperty('sourceId');
        } finally {
          readCreationMetadata.mockRestore();
        }
      },
    );

    it.each(['load', 'resume'] as const)(
      'suppresses model worktree context only for Channel-owned %s restores',
      async (action) => {
        const bridge = fakeBridge();
        const readCreationMetadata = vi
          .spyOn(SessionService.prototype, 'readCreationMetadata')
          .mockResolvedValue({ sourceType: 'channel', sourceId: 'telegram' });
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        try {
          const res = await request(app)
            .post(`/session/channel-session/${action}`)
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({});

          expect(res.status).toBe(200);
          const calls =
            action === 'load' ? bridge.loadCalls : bridge.resumeCalls;
          expect(calls).toEqual([
            {
              sessionId: 'channel-session',
              workspaceCwd: WS_BOUND,
              suppressWorktreeContextRestore: true,
              deferRestoreAskUserQuestionPrompt: true,
              sourceType: 'channel',
              sourceId: 'telegram',
              ...(action === 'load'
                ? { historyReplay: 'response', deferShellAck: true }
                : {}),
            },
          ]);
        } finally {
          readCreationMetadata.mockRestore();
        }
      },
    );

    it.each(['load', 'resume'] as const)(
      'uses a declared Channel source for a legacy %s without persisted source metadata',
      async (action) => {
        const bridge = fakeBridge();
        const readCreationMetadata = vi
          .spyOn(SessionService.prototype, 'readCreationMetadata')
          .mockResolvedValue({});
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        try {
          const res = await request(app)
            .post(`/session/legacy-channel-session/${action}`)
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({ sourceType: 'channel', sourceId: 'telegram' });

          expect(res.status).toBe(200);
          const calls =
            action === 'load' ? bridge.loadCalls : bridge.resumeCalls;
          expect(calls).toEqual([
            {
              sessionId: 'legacy-channel-session',
              workspaceCwd: WS_BOUND,
              suppressWorktreeContextRestore: true,
              deferRestoreAskUserQuestionPrompt: true,
              sourceType: 'channel',
              sourceId: 'telegram',
              ...(action === 'load'
                ? { historyReplay: 'response', deferShellAck: true }
                : {}),
            },
          ]);
        } finally {
          readCreationMetadata.mockRestore();
        }
      },
    );

    it('does not defer a Channel restore on a bridge without deferred admission', async () => {
      const bridge = fakeBridge();
      delete (bridge as Partial<AcpSessionBridge>)
        .fireDeferredRestoreAskUserQuestionPrompt;
      const readCreationMetadata = vi
        .spyOn(SessionService.prototype, 'readCreationMetadata')
        .mockResolvedValue({ sourceType: 'channel', sourceId: 'telegram' });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      try {
        const res = await request(app)
          .post('/session/channel-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({});

        expect(res.status).toBe(200);
        expect(bridge.loadCalls[0]).toMatchObject({
          suppressWorktreeContextRestore: true,
        });
        expect(bridge.loadCalls[0]).not.toHaveProperty(
          'deferRestoreAskUserQuestionPrompt',
        );
        expect(
          bridge.fireDeferredRestoreAskUserQuestionPromptCalls,
        ).toHaveLength(0);
      } finally {
        readCreationMetadata.mockRestore();
      }
    });

    it('does not defer a Channel restore on a bridge without deferred discard', async () => {
      const bridge = fakeBridge();
      delete (bridge as Partial<AcpSessionBridge>)
        .discardDeferredRestoreAskUserQuestionPrompt;
      const readCreationMetadata = vi
        .spyOn(SessionService.prototype, 'readCreationMetadata')
        .mockResolvedValue({ sourceType: 'channel', sourceId: 'telegram' });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      try {
        const res = await request(app)
          .post('/session/channel-session/load')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({});

        expect(res.status).toBe(200);
        expect(bridge.loadCalls[0]).toMatchObject({
          suppressWorktreeContextRestore: true,
        });
        expect(bridge.loadCalls[0]).not.toHaveProperty(
          'deferRestoreAskUserQuestionPrompt',
        );
        expect(
          bridge.fireDeferredRestoreAskUserQuestionPromptCalls,
        ).toHaveLength(0);
      } finally {
        readCreationMetadata.mockRestore();
      }
    });

    it.each(['load', 'resume'] as const)(
      'restores mixed-case reserved-source transcripts on ordinary workspace runtimes (%s)',
      async (action) => {
        const sessionId = '550e8400-e29b-41d4-a716-446655440140';
        const storageSessionId = sessionId.toUpperCase();
        const bridge = fakeBridge();
        const findSessionId = vi
          .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
          .mockResolvedValue(storageSessionId);
        const readCreationMetadata = vi
          .spyOn(SessionService.prototype, 'readCreationMetadata')
          .mockImplementation(async (candidateId) =>
            candidateId === storageSessionId
              ? { sourceType: 'standalone' }
              : {},
          );
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        try {
          const res = await request(app)
            .post(`/session/${sessionId}/${action}`)
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({});

          expect(res.status).toBe(200);
          expect(findSessionId).toHaveBeenCalledWith(sessionId);
          expect(readCreationMetadata).toHaveBeenCalledWith(storageSessionId);
          const calls =
            action === 'load' ? bridge.loadCalls : bridge.resumeCalls;
          expect(calls).toHaveLength(1);
          expect(calls[0]).not.toHaveProperty('sourceType');
          expect(calls[0]).not.toHaveProperty('sourceId');
        } finally {
          findSessionId.mockRestore();
          readCreationMetadata.mockRestore();
        }
      },
    );

    it.each(['load', 'resume'] as const)(
      'takes the %s shared restore guard on the request session id',
      async (action) => {
        const sessionId = '550e8400-e29b-41d4-a716-446655440144';
        const storageSessionId = sessionId.toUpperCase();
        const bridge = fakeBridge();
        const findSessionId = vi
          .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
          .mockResolvedValue(storageSessionId);
        const readCreationMetadata = vi
          .spyOn(SessionService.prototype, 'readCreationMetadata')
          .mockResolvedValue({});
        const runSharedMany = vi.spyOn(
          SessionArchiveCoordinator.prototype,
          'runSharedMany',
        );
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        try {
          const res = await request(app)
            .post(`/session/${sessionId}/${action}`)
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({});

          expect(res.status).toBe(200);
          // The coordinator canonicalizes lock keys, so holding the
          // request spelling alone contends with the raw-spelled
          // exclusive batch locks (pinned in session-archive.test.ts).
          expect(runSharedMany).toHaveBeenCalledWith(
            [sessionId],
            expect.any(Function),
          );
          expect(findSessionId).toHaveBeenCalledTimes(1);
        } finally {
          runSharedMany.mockRestore();
          findSessionId.mockRestore();
          readCreationMetadata.mockRestore();
        }
      },
    );

    it.each(['load', 'resume'] as const)(
      'keeps a differently spelled both-states %s conflict strict',
      async (action) => {
        const sessionId = '550e8400-e29b-41d4-a716-446655440147';
        const storageSessionId = sessionId.toUpperCase();
        const bridge = fakeBridge();
        const conflict = new SessionIdCaseConflictError(
          sessionId,
          storageSessionId,
        );
        const findSessionId = vi
          .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
          .mockRejectedValue(conflict);
        const getSessionLocation = vi
          .spyOn(SessionService.prototype, 'getSessionLocation')
          .mockRejectedValue(
            Object.assign(new Error('catalog failed'), { code: 'EIO' }),
          );
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        try {
          const res = await request(app)
            .post(`/session/${sessionId}/${action}`)
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({});

          expect(res.status).toBe(409);
          expect(res.body.code).toBe('session_conflict');
          expect(getSessionLocation).not.toHaveBeenCalled();
          expect(bridge.loadCalls).toEqual([]);
          expect(bridge.resumeCalls).toEqual([]);
        } finally {
          getSessionLocation.mockRestore();
          findSessionId.mockRestore();
        }
      },
    );

    it.each(['load', 'resume'] as const)(
      'rejects ordinary %s case conflicts before bridge dispatch',
      async (action) => {
        const sessionId = '550e8400-e29b-41d4-a716-446655440141';
        const bridge = fakeBridge();
        const findSessionId = vi
          .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
          .mockRejectedValue(new SessionIdCaseConflictError(sessionId));
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        try {
          const res = await request(app)
            .post(`/session/${sessionId}/${action}`)
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({});

          expect(res.status).toBe(409);
          expect(res.body).toMatchObject({
            code: 'session_conflict',
            sessionId,
          });
          expect(bridge.loadCalls).toEqual([]);
          expect(bridge.resumeCalls).toEqual([]);
        } finally {
          findSessionId.mockRestore();
        }
      },
    );

    it('releases restore ownership after invalid approvalMode', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const invalid = await request(app)
        .post('/session/persisted-approval/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ approvalMode: 'YOLO' });
      expect(invalid.status).toBe(400);
      expect(invalid.body.code).toBe('invalid_approval_mode');

      const valid = await request(app)
        .post('/session/persisted-approval/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});
      expect(valid.status).toBe(200);
      expect(bridge.loadCalls).toEqual([
        {
          sessionId: 'persisted-approval',
          workspaceCwd: WS_BOUND,
          historyReplay: 'response',
          deferShellAck: true,
        },
      ]);
    });

    it('passes explicit primary cwd through to the bridge', async () => {
      const bridge = fakeBridge({
        loadImpl: async (req) => ({
          sessionId: req.sessionId,
          workspaceCwd: req.workspaceCwd,
          attached: false,
          clientId: 'client-load',
          state: { configOptions: [] },
        }),
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session/persisted-2/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: WS_BOUND });

      expect(res.status).toBe(200);
      expect(res.body.state).toEqual({ configOptions: [] });
      expect(bridge.loadCalls).toEqual([
        {
          sessionId: 'persisted-2',
          workspaceCwd: WS_BOUND,
          historyReplay: 'response',
          deferShellAck: true,
        },
      ]);
    });

    it('surfaces response-mode replay details from load', async () => {
      const bridge = fakeBridge({
        loadImpl: async (req) => ({
          sessionId: req.sessionId,
          workspaceCwd: req.workspaceCwd,
          attached: false,
          clientId: 'client-load',
          state: {},
          partial: true,
          replayError: 'replay boom',
          eventEpoch: 'epoch-load',
          replayDegraded: true,
        }),
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/persisted-partial/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        partial: true,
        replayError: 'replay boom',
        eventEpoch: 'epoch-load',
        replayDegraded: true,
      });
      expect(bridge.loadCalls).toEqual([
        {
          sessionId: 'persisted-partial',
          workspaceCwd: realpathSync.native(process.cwd()),
          historyReplay: 'response',
          deferShellAck: true,
        },
      ]);
    });

    it('redacts skill bodies from the load response replay arrays (#9234)', async () => {
      const commandsEvent = {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'persisted-replay',
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'help', description: 'Help' },
              { name: 'workflows', description: 'Manage workflows' },
            ],
            _meta: {
              availableSkills: ['bugfix'],
              availableSkillDetails: [
                { name: 'bugfix', body: 'x'.repeat(600_000) },
              ],
            },
          },
        },
      } satisfies BridgeEvent;
      const textEvent = {
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'persisted-replay',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'hi' },
          },
        },
      } satisfies BridgeEvent;
      // The in-flight journal can hold a fresher snapshot than the compacted
      // turns (mid-turn load); it must be redacted too.
      const journalCommandsEvent = {
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'persisted-replay',
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'help', description: 'Help' },
              { name: 'workflows', description: 'Manage workflows' },
            ],
            _meta: {
              availableSkills: ['bugfix'],
              availableSkillDetails: [
                { name: 'bugfix', body: 'y'.repeat(600_000) },
              ],
            },
          },
        },
      } satisfies BridgeEvent;
      const bridge = fakeBridge({
        loadImpl: async (req) => ({
          sessionId: req.sessionId,
          workspaceCwd: req.workspaceCwd,
          attached: false,
          clientId: 'client-load',
          state: {},
          compactedReplay: [commandsEvent],
          liveJournal: [journalCommandsEvent, textEvent],
        }),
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
              trusted: true,
              bridge,
            }),
          ]),
        },
      );
      const res = await request(app)
        .post('/session/persisted-replay/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: WS_BOUND });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ sessionId: 'persisted-replay' });
      const replay = res.body.compactedReplay as Array<{
        data: { update: Record<string, unknown> };
      }>;
      // Pin the full envelope (id/v/type/data.sessionId) so envelope-level
      // regressions in the reshape cannot ship green (review R3-2).
      expect(replay[0]).toEqual({
        ...commandsEvent,
        data: {
          ...commandsEvent.data,
          update: {
            ...commandsEvent.data.update,
            _meta: { availableSkills: ['bugfix'] },
          },
        },
      });
      const journal = res.body.liveJournal as Array<{
        data: { update: Record<string, unknown> };
      }>;
      expect(journal[0]).toEqual({
        ...journalCommandsEvent,
        data: {
          ...journalCommandsEvent.data,
          update: {
            ...journalCommandsEvent.data.update,
            _meta: { availableSkills: ['bugfix'] },
          },
        },
      });
      expect(journal[1]).toEqual(textEvent);
      expect(JSON.stringify(res.body)).not.toContain('x'.repeat(64));
      expect(JSON.stringify(res.body)).not.toContain('y'.repeat(64));
      // Bus events are shared with other subscribers (e.g. the /acp pump);
      // the redaction must reshape immutably, never mutate the source.
      expect(
        (commandsEvent.data.update._meta as Record<string, unknown>)[
          'availableSkillDetails'
        ],
      ).toBeDefined();
    });

    it('redacts flat persisted-transcript frames in replay arrays (#9234)', async () => {
      // Persisted-transcript frames carry the ACP update flat under `data`
      // (no `update` wrapper); the redactor must handle both shapes.
      const flatCommandsEvent = {
        id: 7,
        v: 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'help', description: 'Help' }],
          _meta: {
            availableSkills: ['bugfix'],
            availableSkillDetails: [
              { name: 'bugfix', body: 'LEAK-CANARY-SKILL-BODY'.repeat(100) },
            ],
          },
        },
      } satisfies BridgeEvent;
      const bridge = fakeBridge({
        loadImpl: async (req) => ({
          sessionId: req.sessionId,
          workspaceCwd: req.workspaceCwd,
          attached: false,
          clientId: 'client-load',
          state: {},
          compactedReplay: [flatCommandsEvent],
        }),
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/persisted-flat/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});

      expect(res.status).toBe(200);
      const replay = res.body.compactedReplay as Array<{
        data: Record<string, unknown>;
      }>;
      expect(replay[0]).toEqual({
        ...flatCommandsEvent,
        data: {
          ...flatCommandsEvent.data,
          _meta: { availableSkills: ['bugfix'] },
        },
      });
      expect(JSON.stringify(res.body)).not.toContain('LEAK-CANARY-SKILL-BODY');
    });

    it('redacts workflows from untrusted load response replay arrays', async () => {
      const commandsEvent = {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId: 'untrusted-replay',
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'help', description: 'Help' },
              { name: 'workflows', description: 'Manage workflows' },
            ],
          },
        },
      } satisfies BridgeEvent;
      const bridge = fakeBridge({
        loadImpl: async (req) => ({
          sessionId: req.sessionId,
          workspaceCwd: req.workspaceCwd,
          attached: false,
          clientId: 'client-load',
          state: {},
          compactedReplay: [commandsEvent],
          lifecycleReplay: [commandsEvent],
        }),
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
              trusted: false,
              bridge,
            }),
          ]),
        },
      );

      const res = await request(app)
        .post('/session/untrusted-replay/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: WS_BOUND });

      expect(res.status).toBe(200);
      expect(res.body.compactedReplay[0].data.update.availableCommands).toEqual(
        [{ name: 'help', description: 'Help' }],
      );
      expect(res.body.lifecycleReplay[0].data.update.availableCommands).toEqual(
        [{ name: 'help', description: 'Help' }],
      );
      expect(commandsEvent.data.update.availableCommands).toHaveLength(2);
    });

    it('passes client identity headers through to load/resume bridge calls', async () => {
      for (const action of ['load', 'resume'] as const) {
        const bridge = fakeBridge();
        const app = createServeApp(baseOpts, undefined, { bridge });
        const res = await request(app)
          .post(`/session/persisted-1/${action}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .set('X-Qwen-Client-Id', 'client-1')
          .send({});
        expect(res.status).toBe(200);
        const calls = action === 'load' ? bridge.loadCalls : bridge.resumeCalls;
        expect(calls).toEqual([
          {
            sessionId: 'persisted-1',
            workspaceCwd: realpathSync.native(process.cwd()),
            ...(action === 'load'
              ? { historyReplay: 'response', deferShellAck: true }
              : {}),
            clientId: 'client-1',
          },
        ]);
      }
    });

    it('400s malformed cwd before touching the bridge', async () => {
      for (const action of ['load', 'resume'] as const) {
        const bridge = fakeBridge();
        const app = createServeApp(baseOpts, undefined, { bridge });
        const res = await request(app)
          .post(`/session/persisted-3/${action}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: 'relative/path' });

        expect(res.status).toBe(400);
        expect(bridge.loadCalls).toHaveLength(0);
        expect(bridge.resumeCalls).toHaveLength(0);
      }
    });

    it('404s unknown explicit cwd before touching the bridge', async () => {
      const missingCwd = path.join(
        os.tmpdir(),
        `qwen-missing-workspace-${Date.now()}`,
      );
      for (const action of ['load', 'resume'] as const) {
        const bridge = fakeBridge();
        const app = createServeApp(baseOpts, undefined, { bridge });
        const res = await request(app)
          .post(`/session/persisted-unknown/${action}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: missingCwd });

        // An explicit cwd with no registry entry is a PERMANENT absence
        // (404 workspace_not_found), distinct from the reversible
        // non-active states (400 workspace_mismatch). The channel wake path
        // keys its Gone classification on this 404.
        expect(res.status).toBe(404);
        expect(res.body.code).toBe('workspace_not_found');
        expect(res.body.boundWorkspace).toBe(process.cwd());
        expect(res.body.requestedWorkspace).toBe(missingCwd);
        expect(bridge.loadCalls).toHaveLength(0);
        expect(bridge.resumeCalls).toHaveLength(0);
      }
    });

    it.each(['draining', 'transitioning', 'blocked'] as const)(
      '400s workspace_mismatch (not 404) for a %s workspace on load and resume',
      async (state) => {
        // G14: an entry that EXISTS but is reversibly non-active must stay
        // out of the permanent-absence (404 workspace_not_found) branch.
        // Only a cwd with NO registry entry is a gone workspace; draining /
        // transitioning / blocked still have an entry and answer 400
        // workspace_mismatch, so the channel wake path must not classify
        // them as Gone.
        for (const action of ['load', 'resume'] as const) {
          const primaryBridge = fakeBridge();
          const secondaryBridge = fakeBridge();
          const secondary = makeWorkspaceRuntimeForTest({
            workspaceId: 'ws-secondary',
            workspaceCwd: WS_DIFFERENT,
            primary: false,
            bridge: secondaryBridge,
          });
          const registry = createWorkspaceRegistry([
            makeWorkspaceRuntimeForTest({
              workspaceId: 'ws-primary',
              workspaceCwd: WS_BOUND,
              primary: true,
              bridge: primaryBridge,
            }),
            secondary,
          ]);
          const app = createServeApp(
            { ...baseOpts, workspace: WS_BOUND },
            undefined,
            { bridge: primaryBridge, workspaceRegistry: registry },
          );
          const entry = registry.getEntryByWorkspaceCwd(WS_DIFFERENT);
          expect(entry).toBeDefined();
          if (state === 'draining') {
            expect(registry.beginDrain(secondary)).toBe(true);
          } else if (state === 'transitioning') {
            expect(registry.beginReplacement(entry!, 'rev-2')).toBe(true);
          } else {
            registry.blockReplacement(entry!, 'apply failed');
          }
          expect(entry!.state).toBe(state);

          const res = await request(app)
            .post(`/session/reversible-${state}/${action}`)
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({ cwd: WS_DIFFERENT });

          expect(res.status).toBe(400);
          expect(res.body.code).toBe('workspace_mismatch');
          expect(primaryBridge.loadCalls).toHaveLength(0);
          expect(primaryBridge.resumeCalls).toHaveLength(0);
          expect(secondaryBridge.loadCalls).toHaveLength(0);
          expect(secondaryBridge.resumeCalls).toHaveLength(0);
        }
      },
    );

    it('400s a non-string cwd before touching the bridge', async () => {
      // Mirrors the `POST /session` malformed-`cwd`-shape test: a
      // client/orchestrator serialization bug (`cwd: null`,
      // `cwd: 123`, `cwd: {}`) must surface as a typed 400 instead of
      // silently falling back to the bound workspace.
      for (const action of ['load', 'resume'] as const) {
        for (const cwd of [null, 123, {}, []]) {
          const bridge = fakeBridge();
          const app = createServeApp(baseOpts, undefined, { bridge });
          const res = await request(app)
            .post(`/session/persisted-mal/${action}`)
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({ cwd });

          expect(res.status).toBe(400);
          expect(bridge.loadCalls).toHaveLength(0);
          expect(bridge.resumeCalls).toHaveLength(0);
        }
      }
    });

    it('400s a cwd longer than MAX_WORKSPACE_PATH_LENGTH before touching the bridge', async () => {
      // Same length cap as `POST /session` (matches Linux PATH_MAX
      // 4096) — defends downstream interpolations from
      // amplification on the loopback-default-no-token path.
      const longCwd = `/${'a'.repeat(MAX_WORKSPACE_PATH_LENGTH)}`;
      for (const action of ['load', 'resume'] as const) {
        const bridge = fakeBridge();
        const app = createServeApp(baseOpts, undefined, { bridge });
        const res = await request(app)
          .post(`/session/persisted-long/${action}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ cwd: longCwd });

        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(
          new RegExp(
            `exceeds the ${MAX_WORKSPACE_PATH_LENGTH}-character limit`,
          ),
        );
        expect(bridge.loadCalls).toHaveLength(0);
        expect(bridge.resumeCalls).toHaveLength(0);
      }
    });

    it('404s when the bridge reports an unknown persisted session', async () => {
      const bridge = fakeBridge({
        loadImpl: async (req) => {
          throw new SessionNotFoundError(req.sessionId);
        },
        resumeImpl: async (req) => {
          throw new SessionNotFoundError(req.sessionId);
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const loadRes = await request(app)
        .post('/session/missing/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});
      expect(loadRes.status).toBe(404);
      expect(loadRes.body).toMatchObject({
        code: 'session_not_found',
        sessionId: 'missing',
      });

      const resumeRes = await request(app)
        .post('/session/missing/resume')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});

      expect(resumeRes.status).toBe(404);
      expect(resumeRes.body.sessionId).toBe('missing');
    });

    it('409 + Retry-After when the bridge throws RestoreInProgressError', async () => {
      const bridge = fakeBridge({
        loadImpl: async () => {
          throw new RestoreInProgressError('persisted-race', 'resume', 'load');
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/persisted-race/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});

      expect(res.status).toBe(409);
      expect(res.headers['retry-after']).toBe('5');
      expect(res.body).toMatchObject({
        code: 'restore_in_progress',
        sessionId: 'persisted-race',
        activeAction: 'resume',
        requestedAction: 'load',
      });
    });

    it('504 + Retry-After when session restore exceeds its deadline', async () => {
      const bridge = fakeBridge({
        loadImpl: async () => {
          throw new SessionRestoreTimeoutError(
            'persisted-timeout',
            'load',
            60_000,
          );
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/persisted-timeout/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});

      expect(res.status).toBe(504);
      // The fence this 504 creates outlives a full budget, so the hint has to
      // be derived from it rather than the ordinary 5s.
      expect(res.headers['retry-after']).toBe('60');
      expect(res.body).toMatchObject({
        code: 'session_restore_timeout',
        errorKind: 'restore_timeout',
        retryable: true,
        sessionId: 'persisted-timeout',
        action: 'load',
        timeoutMs: 60_000,
      });
    });

    it.each(['load', 'resume'] as const)(
      'omits the abandoned-restore backoff when session/%s expires before dispatch',
      async (action) => {
        const restore = async () => {
          throw new SessionRestoreTimeoutError(
            'preparation-timeout',
            action,
            15_000,
            false,
          );
        };
        const bridge = fakeBridge({ loadImpl: restore, resumeImpl: restore });
        const app = createServeApp(baseOpts, undefined, { bridge });
        const res = await request(app)
          .post(`/session/preparation-timeout/${action}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({});
        expect(res.status).toBe(504);
        expect(res.headers['retry-after']).toBeUndefined();
        expect(res.body).toMatchObject({
          code: 'session_restore_timeout',
          errorKind: 'restore_timeout',
          retryable: true,
          dispatched: false,
          sessionId: 'preparation-timeout',
          action,
          timeoutMs: 15_000,
        });
      },
    );

    it('carries the fence reason and backoff on a same-id retry', async () => {
      // The bridge-side hint has to survive the wire: without this, restoring
      // the old hardcoded 5s or dropping reason/retryable ships green.
      const bridge = fakeBridge({
        loadImpl: async () => {
          throw new RestoreInProgressError('persisted-fenced', 'load', 'load', {
            reason: 'awaiting_abandoned_cleanup',
            retryAfterSeconds: 90,
          });
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/persisted-fenced/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});

      expect(res.status).toBe(409);
      expect(res.headers['retry-after']).toBe('90');
      expect(res.body).toMatchObject({
        code: 'restore_in_progress',
        reason: 'awaiting_abandoned_cleanup',
        retryable: true,
        sessionId: 'persisted-fenced',
      });
    });

    it('503s fresh session work for every channel quarantine reason', async () => {
      for (const reason of [
        'restore_cleanup_failed',
        'restore_settlement_overdue',
        'new_session_cleanup_failed',
        'new_session_settlement_overdue',
        'channel_exit_unverified',
      ] as const) {
        const bridge = fakeBridge({
          resumeImpl: async () => {
            throw new BridgeChannelQuarantinedError(reason, 90);
          },
        });
        const app = createServeApp(baseOpts, undefined, { bridge });
        const res = await request(app)
          .post('/session/persisted-quarantined/resume')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({});

        expect(res.status).toBe(503);
        // Fresh-id callers never see the same-id 409, so the 503 must carry the
        // operation-budget-scale retry hint itself.
        expect(res.headers['retry-after']).toBe('90');
        expect(res.body).toMatchObject({
          code: 'acp_channel_unavailable',
          errorKind: 'acp_channel_unavailable',
          retryable: true,
          reason,
          retryAfterSeconds: 90,
        });
      }
    });

    it('404s workspace_not_found before touching the bridge for an unregistered non-primary cwd', async () => {
      // The single-workspace daemon has no registry entry for WS_DIFFERENT,
      // so an explicit cwd naming it is a PERMANENT absence (404
      // workspace_not_found), not the reversible workspace_mismatch (400).
      // The resolver must reject before the bridge is ever consulted.
      const bridge = fakeBridge({
        loadImpl: async () => {
          throw new WorkspaceMismatchError(WS_BOUND, WS_DIFFERENT);
        },
      });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );
      const res = await request(app)
        .post('/session/persisted-x/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: WS_DIFFERENT });

      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({
        code: 'workspace_not_found',
        boundWorkspace: WS_BOUND,
        requestedWorkspace: WS_DIFFERENT,
      });
      expect(bridge.loadCalls).toHaveLength(0);
    });

    it('loads an explicit trusted non-primary cwd through that workspace runtime', async () => {
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge({
        loadImpl: async (req) => ({
          sessionId: req.sessionId,
          workspaceCwd: req.workspaceCwd,
          attached: false,
          clientId: 'client-secondary-load',
          state: { workspace: 'secondary' },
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
        { workspaceRegistry: registry },
      );

      const res = await request(app)
        .post('/session/persisted-secondary/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: WS_DIFFERENT });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        sessionId: 'persisted-secondary',
        workspaceCwd: WS_DIFFERENT,
        clientId: 'client-secondary-load',
        state: { workspace: 'secondary' },
      });
      expect(primaryBridge.loadCalls).toHaveLength(0);
      expect(secondaryBridge.loadCalls).toEqual([
        {
          sessionId: 'persisted-secondary',
          workspaceCwd: WS_DIFFERENT,
          historyReplay: 'response',
          deferShellAck: true,
        },
      ]);
    });

    it('rejects restore when the session id is already live in another runtime', async () => {
      const primaryBridge = fakeBridge({
        summaryImpl: (sessionId) => ({
          sessionId,
          workspaceCwd: WS_BOUND,
          createdAt: '2026-05-17T12:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
        }),
      });
      const secondaryBridge = fakeBridge();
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
        { workspaceRegistry: registry },
      );

      const res = await request(app)
        .post('/session/live-primary/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: WS_DIFFERENT });

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        code: 'session_workspace_conflict',
        sessionId: 'live-primary',
        workspaceCwd: WS_DIFFERENT,
        liveWorkspaceCwd: WS_BOUND,
        liveWorkspaceId: 'ws-primary',
      });
      expect(secondaryBridge.loadCalls).toHaveLength(0);
    });

    it('keeps a transitioning restore scoped and rolls its stale result back', async () => {
      const secondaryStarted = deferred();
      const releaseSecondary = deferred();
      const daemonLog = fakeDaemonLog();
      const primaryBridge = fakeBridge();
      const secondaryBridge = fakeBridge({
        loadImpl: async (req) => {
          secondaryStarted.resolve(undefined);
          await releaseSecondary.promise;
          return {
            sessionId: req.sessionId,
            workspaceCwd: req.workspaceCwd,
            attached: false,
            clientId: 'client-secondary-load',
            state: { workspace: 'secondary' },
            hasActivePrompt: false,
          };
        },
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
        { workspaceRegistry: registry, daemonLog },
      );

      const secondaryRequest = request(app)
        .post('/session/concurrent-restore/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: WS_DIFFERENT })
        .then((res) => res);
      await secondaryStarted.promise;
      const secondaryEntry = registry.getEntryByWorkspaceId('ws-secondary');
      expect(secondaryEntry).toBeDefined();
      registry.beginReplacement(secondaryEntry!, 'next');

      const primaryRes = await (async () => {
        try {
          return await request(app)
            .post('/session/concurrent-restore/load')
            .set('Host', `127.0.0.1:${baseOpts.port}`)
            .send({ cwd: WS_BOUND });
        } finally {
          releaseSecondary.resolve(undefined);
        }
      })();

      expect(primaryRes.status).toBe(409);
      expect(primaryRes.body).toMatchObject({
        code: 'session_workspace_conflict',
        sessionId: 'concurrent-restore',
        workspaceCwd: WS_BOUND,
        liveWorkspaceCwd: WS_DIFFERENT,
        liveWorkspaceId: 'ws-secondary',
      });
      expect(daemonLog.warn).toHaveBeenCalledWith(
        'session routing failed',
        expect.objectContaining({
          route: 'POST /session/:id/load',
          resolutionKind: 'workspace_conflict',
          sessionId: 'concurrent-restore',
          workspaceId: 'ws-primary',
          workspaceCwd: WS_BOUND,
          liveWorkspaceId: 'ws-secondary',
          liveWorkspaceCwd: WS_DIFFERENT,
        }),
      );
      expect(primaryBridge.loadCalls).toHaveLength(0);

      const secondaryRes = await secondaryRequest;

      expect(secondaryRes.status).toBe(503);
      expect(secondaryRes.body).toMatchObject({
        code: 'workspace_runtime_unavailable',
      });
      expect(secondaryBridge.loadCalls).toEqual([
        {
          sessionId: 'concurrent-restore',
          workspaceCwd: WS_DIFFERENT,
          historyReplay: 'response',
          deferShellAck: true,
        },
      ]);
      expect(secondaryBridge.killCalls).toEqual([
        {
          sessionId: 'concurrent-restore',
          opts: { requireZeroAttaches: true },
        },
      ]);
    });

    it('surfaces live owner scan failures before restoring into a workspace runtime', async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'qws-owner-scan-'));
      const primaryDir = path.join(root, 'primary');
      const secondaryDir = path.join(root, 'secondary');
      await fsp.mkdir(primaryDir);
      await fsp.mkdir(secondaryDir);
      const primaryCwd = realpathSync.native(primaryDir);
      const secondaryCwd = realpathSync.native(secondaryDir);
      const primaryBridge = fakeBridge({
        summaryImpl: () => {
          throw new Error('summary exploded');
        },
      });
      const secondaryBridge = fakeBridge();
      const registry = createWorkspaceRegistry([
        makeWorkspaceRuntimeForTest({
          workspaceId: 'ws-primary',
          workspaceCwd: primaryCwd,
          primary: true,
          bridge: primaryBridge,
        }),
        makeWorkspaceRuntimeForTest({
          workspaceId: 'ws-secondary',
          workspaceCwd: secondaryCwd,
          primary: false,
          bridge: secondaryBridge,
        }),
      ]);
      const app = createServeApp(
        { ...baseOpts, workspace: primaryCwd },
        undefined,
        { workspaceRegistry: registry },
      );

      const res = await request(app)
        .post('/session/persisted-secondary/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({ cwd: secondaryCwd });

      expect(res.status).toBe(500);
      expect(res.body.error).toContain('summary exploded');
      expect(secondaryBridge.loadCalls).toHaveLength(0);
    });

    it('503 + Retry-After: 5 when the bridge throws SessionLimitExceededError', async () => {
      const bridge = fakeBridge({
        resumeImpl: async () => {
          throw new SessionLimitExceededError(20);
        },
      });
      const app = createServeApp(baseOpts, undefined, { bridge });
      const res = await request(app)
        .post('/session/persisted-y/resume')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({});

      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('5');
      expect(res.body).toMatchObject({
        code: 'session_limit_exceeded',
        limit: 20,
      });
    });

    it('forwards resume-time source metadata to the bridge', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/session/persisted-channel/resume')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          sourceType: 'channel',
          sourceId: 'dingtalk-main',
        });

      expect(res.status).toBe(200);
      expect(bridge.resumeCalls[0]).toMatchObject({
        sessionId: 'persisted-channel',
        workspaceCwd: WS_BOUND,
        sourceType: 'channel',
        sourceId: 'dingtalk-main',
      });
    });

    it('forwards load-time source metadata to the bridge', async () => {
      const bridge = fakeBridge();
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      const res = await request(app)
        .post('/session/persisted-channel/load')
        .set('Host', `127.0.0.1:${baseOpts.port}`)
        .send({
          sourceType: 'channel',
          sourceId: 'dingtalk-main',
        });

      expect(res.status).toBe(200);
      expect(bridge.loadCalls[0]).toMatchObject({
        sessionId: 'persisted-channel',
        workspaceCwd: WS_BOUND,
        sourceType: 'channel',
        sourceId: 'dingtalk-main',
      });
    });

    it('does not let restore-time source metadata replace persisted attribution', async () => {
      const bridge = fakeBridge();
      const readCreationMetadata = vi
        .spyOn(SessionService.prototype, 'readCreationMetadata')
        .mockResolvedValue({ sourceType: 'channel', sourceId: 'feishu-main' });
      const app = createServeApp(
        { ...baseOpts, workspace: WS_BOUND },
        undefined,
        { bridge },
      );

      try {
        const res = await request(app)
          .post('/session/persisted-channel/resume')
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            sourceType: 'channel',
            sourceId: 'dingtalk-main',
          });

        expect(res.status).toBe(200);
        expect(bridge.resumeCalls[0]).toMatchObject({
          sessionId: 'persisted-channel',
          workspaceCwd: WS_BOUND,
          sourceType: 'channel',
          sourceId: 'feishu-main',
        });
      } finally {
        readCreationMetadata.mockRestore();
      }
    });

    it.each(['load', 'resume'] as const)(
      'rejects reserved standalone source metadata on %s',
      async (action) => {
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const res = await request(app)
          .post(`/session/persisted-channel/${action}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sourceType: 'standalone' });

        expect(res.status).toBe(400);
        expect(res.body.code).toBe('reserved_session_source');
        expect(bridge.loadCalls).toHaveLength(0);
        expect(bridge.resumeCalls).toHaveLength(0);
      },
    );

    // A restore that adopted the body's source would relabel the session so
    // the dispatcher sends a real agent run into it.
    it.each(['load', 'resume'] as const)(
      'rejects the reserved agent source on %s',
      async (action) => {
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const res = await request(app)
          .post(`/session/persisted-channel/${action}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sourceType: 'agent', sourceId: 'ag_x' });

        expect(res.status).toBe(400);
        expect(res.body.code).toBe('reserved_session_source');
        expect(bridge.loadCalls).toHaveLength(0);
        expect(bridge.resumeCalls).toHaveLength(0);
      },
    );

    it.each(['load', 'resume'] as const)(
      'rejects sourceId without sourceType on %s',
      async (action) => {
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const res = await request(app)
          .post(`/session/persisted-channel/${action}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({ sourceId: 'dingtalk-main' });

        expect(res.status).toBe(400);
        expect(res.body.code).toBe('invalid_session_source');
        expect(bridge.loadCalls).toHaveLength(0);
        expect(bridge.resumeCalls).toHaveLength(0);
      },
    );

    it.each(['load', 'resume'] as const)(
      'rejects daemon-owned live source metadata on %s',
      async (action) => {
        const bridge = fakeBridge();
        const app = createServeApp(
          { ...baseOpts, workspace: WS_BOUND },
          undefined,
          { bridge },
        );

        const res = await request(app)
          .post(`/session/persisted-channel/${action}`)
          .set('Host', `127.0.0.1:${baseOpts.port}`)
          .send({
            sourceType: 'default',
            sourceId: 'realtime_voice:p1:h1:a1:forged',
          });

        expect(res.status).toBe(400);
        expect(res.body.code).toBe('reserved_session_source');
        expect(bridge.loadCalls).toHaveLength(0);
        expect(bridge.resumeCalls).toHaveLength(0);
      },
    );

    // The restore's disconnect cleanup (kill on !attached, detach on
    // attached) is line-for-line identical to the matching branch on
    // `POST /session`. Routing-side disconnect tests were originally
    // skipped because supertest plus Node's close-event timing is flaky
    // in CI. That constraint is now lifted: driving a real `http.request`
    // and waiting for the SERVER-side response `close` event before
    // releasing the gated operation is stable, and this file now carries
    // four such tests (post-spawn reap, restore cancellation, branch
    // restore, side-task both arms). The workspace-session
    // arms now live in `restoreSessionCore` behind its `isCancelled`
    // predicate, and `server/session-restore.test.ts` drives that predicate
    // directly — no HTTP disconnect needed — so both arms, the telemetry
    // sink and the reservation release are pinned there.
  });
});
