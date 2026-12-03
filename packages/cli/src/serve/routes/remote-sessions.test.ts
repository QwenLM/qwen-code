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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { updateSessionAgents } from '@qwen-code/qwen-code-core/agents/session-agents/binding-store.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import { registerRemoteSessionRoutes } from './remote-sessions.js';

function createRuntime(options: {
  workspaceId: string;
  workspaceCwd: string;
  primary: boolean;
  trusted: boolean;
  liveSessions?: Map<string, { source?: { type: string } }>;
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
          hasActivePrompt: false,
          ...(found.source ? { sourceType: found.source.type } : {}),
        };
      },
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
  let liveSessions: Map<string, { source?: { type: string } }>;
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
    registry = createWorkspaceRegistry([
      createRuntime({
        workspaceId: 'ws-primary',
        workspaceCwd: primaryCwd,
        primary: true,
        trusted: true,
      }),
      createRuntime({
        workspaceId: 'ws-secondary',
        workspaceCwd: secondaryCwd,
        primary: false,
        trusted: true,
        liveSessions,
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
      isPrimaryWorkspaceTrusted: () => true,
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

  it('rejects a hidden agent session when requested as an ordinary qwen-session', async () => {
    const nativeSessionId = '44444444-4444-4444-8444-444444444444';
    const entry = registry.getEntryByWorkspaceId('ws-secondary')!;
    const gen = entry.current!.workspaceGeneration!;
    liveSessions.set(nativeSessionId, { source: { type: 'agent' } });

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
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('reserved_session_source');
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
          };
        },
      ),
    );

    // Ensure storage directory exists cleanly even when JSONL is absent yet.
    const storage = new Storage(secondaryCwd);
    await fs.mkdir(storage.getProjectTempDir(), { recursive: true });

    const ok = await fetch(
      `${baseUrl}/workspaces/ws-secondary/remote-sessions/${nativeSessionId}/transcript?workspaceGeneration=${encodeURIComponent(gen)}&kind=qwen-agent-session&program=qwen`,
    );
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as {
      events: unknown[];
      accessMode: string;
      live: boolean;
    };
    expect(body.accessMode).toBe('read-only');
    expect(body.live).toBe(false);
    expect(Array.isArray(body.events)).toBe(true);

    // Unknown workspace must return 404, never fall back to primary.
    const unknown = await fetch(
      `${baseUrl}/workspaces/ws-does-not-exist/remote-sessions/${nativeSessionId}/transcript?workspaceGeneration=${encodeURIComponent(gen)}&kind=qwen-agent-session&program=qwen`,
    );
    expect(unknown.status).toBe(404);
  });
});
