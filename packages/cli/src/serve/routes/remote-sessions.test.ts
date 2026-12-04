/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { updateSessionAgents } from '@qwen-code/qwen-code-core/agents/session-agents/binding-store.js';
import { SessionTranscriptReader } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { replayTranscriptRecordPage } from '../../acp-integration/session/history-replay-page.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import { getSseOccupancy } from '../sse-occupancy.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import { createServeApp } from '../server.js';
import { registerRemoteSessionRoutes } from './remote-sessions.js';

vi.mock(
  '../../acp-integration/session/history-replay-page.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('../../acp-integration/session/history-replay-page.js')
      >();
    return {
      ...actual,
      replayTranscriptRecordPage: vi.fn(actual.replayTranscriptRecordPage),
    };
  },
);

function createRuntime(options: {
  workspaceId: string;
  workspaceCwd: string;
  primary: boolean;
  trusted: boolean;
  liveSessions?: Map<
    string,
    { source?: { type: string }; hasActivePrompt?: boolean }
  >;
  lastEventId?: number;
}): WorkspaceRuntime {
  const liveSessions = options.liveSessions ?? new Map();
  return {
    workspaceId: options.workspaceId,
    workspaceCwd: options.workspaceCwd,
    sessionRuntimeBaseDir: path.join(options.workspaceCwd, '.qwen-runtime'),
    primary: options.primary,
    trusted: options.trusted,
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: {
      getSessionSummary: (sessionId: string) => {
        const found = liveSessions.get(sessionId);
        if (!found) throw new SessionNotFoundError(sessionId);
        return {
          sessionId,
          hasActivePrompt: found.hasActivePrompt === true,
          ...(found.source ? { sourceType: found.source.type } : {}),
        };
      },
      getSessionLastEventId: () => options.lastEventId ?? 0,
      subscribeEvents: vi.fn(),
    } as unknown as WorkspaceRuntime['bridge'],
    workspaceService: {} as WorkspaceRuntime['workspaceService'],
    routeFileSystemFactory: {} as WorkspaceRuntime['routeFileSystemFactory'],
    clientMcpSenderRegistry: {} as WorkspaceRuntime['clientMcpSenderRegistry'],
  };
}

describe('registerRemoteSessionRoutes', () => {
  let tmpDir: string;
  let primaryCwd: string;
  let secondaryCwd: string;
  let untrustedCwd: string;
  let server: ReturnType<express.Express['listen']>;
  let baseUrl: string;
  let registry: ReturnType<typeof createWorkspaceRegistry>;
  let liveSessions: Map<
    string,
    { source?: { type: string }; hasActivePrompt?: boolean }
  >;
  let primaryLiveSessions: Map<string, { source?: { type: string } }>;
  let primaryTrusted: boolean;
  let origHome: string | undefined;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-sessions-test-'));
    origHome = process.env['HOME'];
    process.env['HOME'] = tmpDir;
    primaryCwd = path.join(tmpDir, 'primary');
    secondaryCwd = path.join(tmpDir, 'secondary');
    untrustedCwd = path.join(tmpDir, 'untrusted');
    await fs.mkdir(primaryCwd, { recursive: true });
    await fs.mkdir(secondaryCwd, { recursive: true });
    await fs.mkdir(untrustedCwd, { recursive: true });

    liveSessions = new Map();
    primaryLiveSessions = new Map();
    primaryTrusted = true;
    registry = createWorkspaceRegistry([
      createRuntime({
        workspaceId: 'ws-primary',
        workspaceCwd: primaryCwd,
        primary: true,
        trusted: true,
        liveSessions: primaryLiveSessions,
      }),
      createRuntime({
        workspaceId: 'ws-secondary',
        workspaceCwd: secondaryCwd,
        primary: false,
        trusted: true,
        liveSessions,
        lastEventId: 42,
      }),
      createRuntime({
        workspaceId: 'ws-untrusted',
        workspaceCwd: untrustedCwd,
        primary: false,
        trusted: false,
      }),
    ]);

    const app = express();
    app.use(express.json());
    registerRemoteSessionRoutes(app, {
      workspaceRegistry: registry,
      isPrimaryWorkspaceTrusted: () => primaryTrusted,
      admissionCaps: {
        aggregate: 1,
        byListener: {
          primary: undefined,
          'local-control': undefined,
          'remote-access': undefined,
        },
      },
    });
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (origHome === undefined) {
      delete process.env['HOME'];
    } else {
      process.env['HOME'] = origHome;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('validates a persisted hidden Qwen Host session from stored ownership as read-only', async () => {
    const nativeSessionId = '11111111-1111-4111-8111-111111111111';
    const entry = registry.getEntryByWorkspaceId('ws-secondary')!;
    const gen = entry.current!.workspaceGeneration!;

    await runWithWorkspaceRuntimeStorage(entry.current!.runtime, () =>
      updateSessionAgents(
        secondaryCwd,
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        (file) => {
          file.bindings['agent-1'] = {
            agentId: 'agent-1',
            nativeSessionId,
            program: 'qwen',
            remotePersona: { name: 'Host test agent' },
          };
        },
      ),
    );

    const res = await fetch(
      `${baseUrl}/workspaces/ws-secondary/remote-sessions/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: 1,
          kind: 'qwen-agent-session',
          workspaceId: 'ws-secondary',
          program: 'qwen',
          nativeSessionId,
          workspaceGeneration: gen,
        }),
      },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      accessMode: string;
      live: boolean;
      capabilities: Record<string, boolean>;
    };
    expect(body.accessMode).toBe('read-only');
    expect(body.live).toBe(false);
    expect(body.capabilities).toEqual({
      readTranscript: true,
      subscribeEvents: false,
      answerQuestion: false,
      approveTool: false,
      stopTurn: false,
      sendPrompt: false,
    });
  });

  it('rejects hidden Qwen session without stored ownership, stale generation, untrusted workspace, and adapter sessions', async () => {
    const entry = registry.getEntryByWorkspaceId('ws-secondary')!;
    const gen = entry.current!.workspaceGeneration!;

    // No ownership record -> 404
    const missing = await fetch(
      `${baseUrl}/workspaces/ws-secondary/remote-sessions/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: 1,
          kind: 'qwen-agent-session',
          workspaceId: 'ws-secondary',
          program: 'qwen',
          nativeSessionId: '22222222-2222-4222-8222-222222222222',
          workspaceGeneration: gen,
        }),
      },
    );
    expect(missing.status).toBe(404);

    // Stale generation -> 409
    const stale = await fetch(
      `${baseUrl}/workspaces/ws-secondary/remote-sessions/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: 1,
          kind: 'qwen-agent-session',
          workspaceId: 'ws-secondary',
          program: 'qwen',
          nativeSessionId: '22222222-2222-4222-8222-222222222222',
          workspaceGeneration: 'stale-gen',
        }),
      },
    );
    expect(stale.status).toBe(409);

    // Adapter session -> 422
    const adapter = await fetch(
      `${baseUrl}/workspaces/ws-secondary/remote-sessions/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: 1,
          kind: 'adapter-session',
          workspaceId: 'ws-secondary',
          program: 'claude',
          nativeSessionId: 'claude-sess-1',
          workspaceGeneration: gen,
        }),
      },
    );
    expect(adapter.status).toBe(422);

    // Untrusted workspace -> 403
    const untrustedEntry = registry.getEntryByWorkspaceId('ws-untrusted')!;
    const untrusted = await fetch(
      `${baseUrl}/workspaces/ws-untrusted/remote-sessions/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: 1,
          kind: 'qwen-session',
          workspaceId: 'ws-untrusted',
          program: 'qwen',
          nativeSessionId: '33333333-3333-4333-8333-333333333333',
          workspaceGeneration: untrustedEntry.current!.workspaceGeneration,
        }),
      },
    );
    expect(untrusted.status).toBe(403);
  });

  it('rejects ordinary session targets from the Host read-only endpoint', async () => {
    const nativeSessionId = '44444444-4444-4444-8444-444444444444';
    const entry = registry.getEntryByWorkspaceId('ws-secondary')!;
    const gen = entry.current!.workspaceGeneration!;
    liveSessions.set(nativeSessionId, {});

    const res = await fetch(
      `${baseUrl}/workspaces/ws-secondary/remote-sessions/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: 1,
          kind: 'qwen-session',
          workspaceId: 'ws-secondary',
          program: 'qwen',
          nativeSessionId,
          workspaceGeneration: gen,
        }),
      },
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('unsupported_session_kind');
    const unsupported = await fetch(
      `${baseUrl}/workspaces/ws-secondary/remote-sessions/${nativeSessionId}/transcript?workspaceGeneration=${encodeURIComponent(gen)}&kind=qwen-agent-session`,
    );
    expect(unsupported.status).toBe(404);
  });

  it('reads transcript for an owned hidden session and rejects unknown workspace without primary fallback', async () => {
    const nativeSessionId = '55555555-5555-4555-8555-555555555555';
    const entry = registry.getEntryByWorkspaceId('ws-secondary')!;
    const gen = entry.current!.workspaceGeneration!;

    await runWithWorkspaceRuntimeStorage(entry.current!.runtime, () =>
      updateSessionAgents(
        secondaryCwd,
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        (file) => {
          file.bindings['agent-1'] = {
            agentId: 'agent-1',
            nativeSessionId,
            program: 'qwen',
            remotePersona: { name: 'Host test agent' },
          };
        },
      ),
    );

    const reader = runWithWorkspaceRuntimeStorage(
      entry.current!.runtime,
      () => new SessionTranscriptReader(secondaryCwd),
    );
    const filePath = reader.getSessionFilePath(nativeSessionId);
    const archivePath = reader.getSessionFilePath(nativeSessionId, 'archived');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const records = [
      'Earlier Host conversation',
      'Persisted Host conversation',
    ].map((text, index) => ({
      uuid: `u${index + 1}`,
      parentUuid: index === 0 ? null : 'u1',
      sessionId: nativeSessionId,
      timestamp: `2026-12-04T00:00:0${index}.000Z`,
      type: 'user',
      cwd: secondaryCwd,
      message: { role: 'user', parts: [{ text }] },
    }));
    await fs.writeFile(
      filePath,
      records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    );

    const url = `${baseUrl}/workspaces/ws-secondary/remote-sessions/${nativeSessionId}/transcript?workspaceGeneration=${encodeURIComponent(gen)}&kind=qwen-agent-session&program=qwen&limit=1`;
    const ok = await fetch(url);
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as {
      events: unknown[];
      nextCursor: string;
      accessMode: string;
      live: boolean;
    };
    expect(body.accessMode).toBe('read-only');
    expect(body.live).toBe(false);
    expect(body.events).toContainEqual(
      expect.objectContaining({
        v: 1,
        type: 'session_update',
        data: expect.objectContaining({
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'Persisted Host conversation' },
        }),
      }),
    );
    expect(body).not.toHaveProperty('records');
    expect(body).not.toHaveProperty('filePath');
    expect(body.nextCursor).toEqual(expect.any(String));
    const nextUrl = `${url}&cursor=${encodeURIComponent(body.nextCursor)}`;
    const next = await fetch(nextUrl);
    expect(next.status).toBe(200);
    expect(await next.json()).toMatchObject({
      hasMore: false,
      events: expect.arrayContaining([
        expect.objectContaining({
          data: expect.objectContaining({
            content: { type: 'text', text: 'Earlier Host conversation' },
          }),
        }),
      ]),
    });

    await fs.mkdir(path.dirname(archivePath), { recursive: true });
    await fs.rename(filePath, archivePath);
    const unavailable = await fetch(nextUrl);
    expect(unavailable.status).toBe(409);
    expect(await unavailable.json()).toMatchObject({
      code: 'transcript_snapshot_unavailable',
    });
    const archived = await fetch(url);
    expect(archived.status).toBe(409);
    expect(await archived.json()).toMatchObject({ code: 'session_archived' });
    await fs.unlink(archivePath);
    const missing = await fetch(url);
    expect(missing.status).toBe(404);

    // Unknown workspace must return 404, never fall back to primary.
    const unknown = await fetch(
      `${baseUrl}/workspaces/ws-does-not-exist/remote-sessions/${nativeSessionId}/transcript?workspaceGeneration=${encodeURIComponent(gen)}&kind=qwen-agent-session&program=qwen`,
    );
    expect(unknown.status).toBe(404);
  });

  it('counts a live read-only stream against admission and releases its slot on disconnect', async () => {
    const nativeSessionId = '66666666-6666-4666-8666-666666666666';
    liveSessions.set(nativeSessionId, { source: { type: 'agent' } });
    const entry = registry.getEntryByWorkspaceId('ws-secondary')!.current!;
    vi.mocked(entry.runtime.bridge.subscribeEvents).mockImplementation(
      (_sessionId, options) => ({
        async *[Symbol.asyncIterator]() {
          yield {
            id: 1,
            v: 1 as const,
            type: 'session_update' as const,
            data: { sessionUpdate: 'agent_message_chunk' },
          };
          if (!options?.signal?.aborted) {
            await new Promise<void>((resolve) => {
              options?.signal?.addEventListener('abort', () => resolve(), {
                once: true,
              });
            });
          }
        },
      }),
    );
    const url = `${baseUrl}/workspaces/ws-secondary/remote-sessions/${nativeSessionId}/events?workspaceGeneration=${entry.workspaceGeneration}&kind=qwen-agent-session`;
    const controller = new AbortController();
    try {
      const initial = await fetch(url, { signal: controller.signal });
      expect(initial.status).toBe(200);
      expect(initial.headers.get('x-accel-buffering')).toBe('no');
      expect(getSseOccupancy().total).toBe(1);
      const refused = await fetch(url, { signal: controller.signal });
      expect(refused.status).toBe(503);
      expect(await refused.json()).toMatchObject({
        code: 'sse_connection_limit_exceeded',
      });
      expect(entry.runtime.bridge.subscribeEvents).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort();
    }
    await vi.waitFor(() => expect(getSseOccupancy().total).toBe(0));
  });

  it('returns a JSON internal error when event ownership verification throws', async () => {
    const nativeSessionId = '77777777-7777-4777-8777-777777777777';
    const entry = registry.getEntryByWorkspaceId('ws-secondary')!.current!;
    const bridge = entry.runtime.bridge as unknown as {
      getSessionSummary: (id: string) => unknown;
    };
    const original = bridge.getSessionSummary;
    bridge.getSessionSummary = (id: string) => {
      if (id === nativeSessionId) throw new Error('storage unavailable');
      return original(id);
    };

    const res = await fetch(
      `${baseUrl}/workspaces/ws-secondary/remote-sessions/${nativeSessionId}/events?workspaceGeneration=${encodeURIComponent(entry.workspaceGeneration!)}&kind=qwen-agent-session`,
    );
    expect(res.status).toBe(500);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('internal_error');
  });

  it('maps an invalid transcript cursor to a 400 JSON response', async () => {
    const nativeSessionId = '88888888-8888-4888-8888-888888888888';
    const entry = registry.getEntryByWorkspaceId('ws-secondary')!;
    const gen = entry.current!.workspaceGeneration!;

    await runWithWorkspaceRuntimeStorage(entry.current!.runtime, () =>
      updateSessionAgents(
        secondaryCwd,
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
        (file) => {
          file.bindings['agent-1'] = {
            agentId: 'agent-1',
            nativeSessionId,
            program: 'qwen',
            remotePersona: { name: 'Host test agent' },
          };
        },
      ),
    );

    const res = await fetch(
      `${baseUrl}/workspaces/ws-secondary/remote-sessions/${nativeSessionId}/transcript?workspaceGeneration=${encodeURIComponent(gen)}&kind=qwen-agent-session&program=qwen&cursor=garbage`,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('invalid_transcript_cursor');
  });

  it('reflects primary trust revocation on resolve and emits remote_session_stale on SSE', async () => {
    const nativeSessionId = '99999999-9999-4999-8999-999999999999';
    primaryLiveSessions.set(nativeSessionId, {
      source: { type: 'agent' },
    });
    const entry = registry.getEntryByWorkspaceId('ws-primary')!.current!;
    const gen = entry.workspaceGeneration!;
    let releaseNextEvent: (() => void) | undefined;
    const nextEventReady = new Promise<void>((resolve) => {
      releaseNextEvent = resolve;
    });
    vi.mocked(entry.runtime.bridge.subscribeEvents).mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        yield {
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'before revoke' },
          },
        };
        await nextEventReady;
        yield {
          id: 2,
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'after revoke' },
          },
        };
      },
    }));

    const sseRes = await fetch(
      `${baseUrl}/workspaces/ws-primary/remote-sessions/${nativeSessionId}/events?workspaceGeneration=${encodeURIComponent(gen)}&kind=qwen-agent-session`,
    );
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await reader.read();
    expect(decoder.decode(firstChunk.value)).toContain('before revoke');

    primaryTrusted = false;
    const resolveRes = await fetch(
      `${baseUrl}/workspaces/ws-primary/remote-sessions/resolve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: 1,
          kind: 'qwen-agent-session',
          workspaceId: 'ws-primary',
          program: 'qwen',
          nativeSessionId,
          workspaceGeneration: gen,
        }),
      },
    );
    expect(resolveRes.status).toBe(403);
    expect(await resolveRes.json()).toMatchObject({
      code: 'workspace_untrusted',
    });

    releaseNextEvent?.();
    let rest = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (value) rest += decoder.decode(value, { stream: true });
      if (done) break;
    }
    expect(rest).toContain('event: remote_session_stale');
    expect(rest).toContain('"reason":"workspace_untrusted"');
  });

  it('mounts remote-session routes behind bearer authentication in createServeApp', async () => {
    const serveApp = createServeApp({
      hostname: '127.0.0.1',
      port: 4170,
      mode: 'http-bridge',
      workspace: primaryCwd,
      token: 'secret-token',
    });
    const routePath = '/workspaces/ws-unknown/remote-sessions/resolve';
    const unauth = await request(serveApp)
      .post(routePath)
      .set('Host', '127.0.0.1:4170')
      .send({});
    expect(unauth.status).toBe(401);

    const authed = await request(serveApp)
      .post(routePath)
      .set('Host', '127.0.0.1:4170')
      .set('Authorization', 'Bearer secret-token')
      .send({
        version: 1,
        kind: 'qwen-agent-session',
        workspaceId: 'ws-unknown',
        program: 'qwen',
        nativeSessionId: '11111111-1111-4111-8111-111111111111',
        workspaceGeneration: 'gen-1',
      });
    expect(authed.status).toBe(404);
    expect(authed.body).toMatchObject({
      code: 'workspace_not_found',
    });
  });

  it('finalizes a dangling tool call when a live-but-idle session is read', async () => {
    const nativeSessionId = '66666666-6666-4666-8666-666666666666';
    const entry = registry.getEntryByWorkspaceId('ws-secondary')!;
    const gen = entry.current!.workspaceGeneration!;
    await runWithWorkspaceRuntimeStorage(entry.current!.runtime, () =>
      updateSessionAgents(
        secondaryCwd,
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
        (file) => {
          file.bindings['agent-2'] = {
            agentId: 'agent-2',
            nativeSessionId,
            program: 'qwen',
            remotePersona: { name: 'Host test agent' },
          };
        },
      ),
    );
    const reader = runWithWorkspaceRuntimeStorage(
      entry.current!.runtime,
      () => new SessionTranscriptReader(secondaryCwd),
    );
    const filePath = reader.getSessionFilePath(nativeSessionId);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: nativeSessionId,
        timestamp: '2026-12-04T00:00:00.000Z',
        type: 'user',
        cwd: secondaryCwd,
        message: { role: 'user', parts: [{ text: 'live idle' }] },
      }) + '\n',
    );
    const url = `${baseUrl}/workspaces/ws-secondary/remote-sessions/${nativeSessionId}/transcript?workspaceGeneration=${encodeURIComponent(gen)}&kind=qwen-agent-session&program=qwen`;

    liveSessions.set(nativeSessionId, {
      source: { type: 'agent-host' },
      hasActivePrompt: false,
    });
    const idle = await fetch(url);
    expect(idle.status).toBe(200);
    const idleBody = (await idle.json()) as {
      live: boolean;
      lastEventId?: number;
    };
    expect(idleBody.live).toBe(true);
    // Watermark captured before the read, so the client can resume the stream.
    expect(idleBody.lastEventId).toBe(42);
    const idleArgs = vi
      .mocked(replayTranscriptRecordPage)
      .mock.calls.at(-1)?.[0];
    expect(idleArgs?.finalizeDangling).toBe(true);

    liveSessions.set(nativeSessionId, {
      source: { type: 'agent-host' },
      hasActivePrompt: true,
    });
    const active = await fetch(url);
    expect(active.status).toBe(200);
    const activeArgs = vi
      .mocked(replayTranscriptRecordPage)
      .mock.calls.at(-1)?.[0];
    expect(activeArgs?.finalizeDangling).toBe(false);
  });
});
