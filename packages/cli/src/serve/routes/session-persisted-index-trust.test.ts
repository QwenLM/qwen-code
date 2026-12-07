/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import express, { type Response } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  SessionTranscriptReader,
  clearSessionTranscriptIndexCacheEntriesForTest,
  getSessionTranscriptPersistedIndexCacheDirForTest,
  getSessionTranscriptPersistedIndexCachePathForTest,
  resetSessionTranscriptIndexCacheForTest,
  setSessionTranscriptPersistedIndexCacheMinBytesForTest,
} from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';
import { registerSessionRoutes } from './session.js';

function makeBridge(): AcpSessionBridge {
  return {
    getSessionSummary: vi.fn((sessionId: string) => {
      throw new SessionNotFoundError(sessionId);
    }),
    getSessionTranscriptPage: vi.fn(async () => ({ records: [] })),
    getSessionTurnIndexPage: vi.fn(async () => ({ turns: [] })),
    flushSessionTranscript: vi.fn(async () => {}),
  } as unknown as AcpSessionBridge;
}

function makeRuntime(opts: {
  workspaceId: string;
  workspaceCwd: string;
  primary: boolean;
  trusted: boolean;
  runtimeBaseDir: string;
}): WorkspaceRuntime {
  return {
    workspaceId: opts.workspaceId,
    workspaceCwd: opts.workspaceCwd,
    primary: opts.primary,
    trusted: opts.trusted,
    bridge: makeBridge(),
    sessionRuntimeBaseDir: opts.runtimeBaseDir,
    routeFileSystemFactory: {
      forRequest: vi.fn(),
      assertCanWrite: vi.fn(),
    } as WorkspaceFileSystemFactory,
  } as WorkspaceRuntime;
}

function makeApp(runtimes: WorkspaceRuntime[]) {
  const app = express();
  app.use(express.json());
  const registry = createWorkspaceRegistry(runtimes);
  const primary = registry.primary;
  registerSessionRoutes(app, {
    boundWorkspace: primary.workspaceCwd,
    bridge: primary.bridge,
    workspaceRegistry: registry,
    archiveCoordinator: {
      runSharedMany: async (_sessionIds, fn) => await fn(),
    } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
    mutate: () => (_req, _res, next) => next(),
    sendBridgeError: (res: Response, err: unknown) => {
      res.status(500).json({
        error: err instanceof Error ? err.message : String(err),
      });
    },
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
  });
  return app;
}

async function writeSessionTranscript(
  workspaceCwd: string,
  sessionId: string,
): Promise<string> {
  const reader = new SessionTranscriptReader(workspaceCwd);
  const filePath = reader.getSessionFilePath(sessionId);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const lines = [
    JSON.stringify({
      uuid: 'u1',
      parentUuid: null,
      sessionId,
      timestamp: '2026-12-07T00:00:00.000Z',
      type: 'user',
      cwd: workspaceCwd,
      version: '0.29.5',
      message: { role: 'user', parts: [{ text: 'hello' }] },
    }),
    JSON.stringify({
      uuid: 'a1',
      parentUuid: 'u1',
      sessionId,
      timestamp: '2026-12-07T00:00:01.000Z',
      type: 'assistant',
      cwd: workspaceCwd,
      version: '0.29.5',
      message: { role: 'model', parts: [{ text: 'reply' }] },
    }),
  ];
  await fs.writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
  return filePath;
}

describe('daemon-local transcript routes persisted index cache trust boundary (R1-3)', () => {
  let tmpDir: string;
  let runtimeDir: string;
  let prevRuntimeDir: string;

  beforeEach(async () => {
    resetSessionTranscriptIndexCacheForTest();
    setSessionTranscriptPersistedIndexCacheMinBytesForTest(0);
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'serve-idx-trust-'));
    runtimeDir = path.join(tmpDir, 'runtime');
    await fs.mkdir(runtimeDir, { recursive: true });
    prevRuntimeDir = Storage.getRuntimeBaseDir();
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  afterEach(async () => {
    resetSessionTranscriptIndexCacheForTest();
    Storage.setRuntimeBaseDir(prevRuntimeDir);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('never creates or populates the persisted index cache on untrusted secondary workspace routes', async () => {
    const primaryCwd = path.join(tmpDir, 'primary');
    const secondaryCwd = path.join(tmpDir, 'secondary-untrusted');
    await fs.mkdir(primaryCwd, { recursive: true });
    await fs.mkdir(secondaryCwd, { recursive: true });
    const sessionId = '11111111-1111-4111-8111-111111111111';
    await writeSessionTranscript(secondaryCwd, sessionId);

    const app = makeApp([
      makeRuntime({
        workspaceId: 'primary',
        workspaceCwd: primaryCwd,
        primary: true,
        trusted: true,
        runtimeBaseDir: runtimeDir,
      }),
      makeRuntime({
        workspaceId: 'sec-untrusted',
        workspaceCwd: secondaryCwd,
        primary: false,
        trusted: false,
        runtimeBaseDir: runtimeDir,
      }),
    ]);

    const cacheDir =
      getSessionTranscriptPersistedIndexCacheDirForTest(runtimeDir);

    const transcriptRes = await request(app).get(
      `/workspaces/sec-untrusted/session/${sessionId}/transcript`,
    );
    expect(transcriptRes.status).toBe(200);
    await expect(fs.stat(cacheDir)).rejects.toThrow();

    clearSessionTranscriptIndexCacheEntriesForTest();
    const turnIndexRes = await request(app).get(
      `/workspaces/sec-untrusted/session/${sessionId}/turn-index`,
    );
    expect(turnIndexRes.status).toBe(200);
    await expect(fs.stat(cacheDir)).rejects.toThrow();

    clearSessionTranscriptIndexCacheEntriesForTest();
    const hooksRes = await request(app).get(
      `/workspaces/sec-untrusted/session/${sessionId}/turns/legacy-record:u1/hooks`,
    );
    expect(hooksRes.status).toBe(200);
    await expect(fs.stat(cacheDir)).rejects.toThrow();

    clearSessionTranscriptIndexCacheEntriesForTest();
    const toolCallsRes = await request(app).get(
      `/workspaces/sec-untrusted/session/${sessionId}/tool-calls?turnId=u1`,
    );
    expect(toolCallsRes.status).toBe(200);
    await expect(fs.stat(cacheDir)).rejects.toThrow();

    // Also exercise the singular primary `/session/:id/turn-index` route when
    // the primary runtime itself is untrusted (D8).
    const untrustedPrimarySid = '33333333-3333-4333-8333-333333333333';
    await writeSessionTranscript(primaryCwd, untrustedPrimarySid);
    const untrustedPrimaryApp = makeApp([
      makeRuntime({
        workspaceId: 'primary',
        workspaceCwd: primaryCwd,
        primary: true,
        trusted: false,
        runtimeBaseDir: runtimeDir,
      }),
    ]);
    clearSessionTranscriptIndexCacheEntriesForTest();
    const singularTurnIndexRes = await request(untrustedPrimaryApp).get(
      `/session/${untrustedPrimarySid}/turn-index`,
    );
    expect(singularTurnIndexRes.status).toBe(200);
    await expect(fs.stat(cacheDir)).rejects.toThrow();
  });

  it('populates the persisted index cache on trusted workspace routes', async () => {
    const primaryCwd = path.join(tmpDir, 'primary');
    const secondaryCwd = path.join(tmpDir, 'secondary-trusted');
    await fs.mkdir(primaryCwd, { recursive: true });
    await fs.mkdir(secondaryCwd, { recursive: true });
    const primarySid = '22222222-2222-4222-8222-222222222221';
    const secondarySid = '22222222-2222-4222-8222-222222222222';
    const primaryFile = await writeSessionTranscript(primaryCwd, primarySid);
    const secondaryFile = await writeSessionTranscript(
      secondaryCwd,
      secondarySid,
    );

    const app = makeApp([
      makeRuntime({
        workspaceId: 'primary',
        workspaceCwd: primaryCwd,
        primary: true,
        trusted: true,
        runtimeBaseDir: runtimeDir,
      }),
      makeRuntime({
        workspaceId: 'sec-trusted',
        workspaceCwd: secondaryCwd,
        primary: false,
        trusted: true,
        runtimeBaseDir: runtimeDir,
      }),
    ]);

    const primaryRes = await request(app).get(
      `/session/${primarySid}/turn-index`,
    );
    expect(primaryRes.status).toBe(200);
    const secondaryRes = await request(app).get(
      `/workspaces/sec-trusted/session/${secondarySid}/transcript`,
    );
    expect(secondaryRes.status).toBe(200);

    expect(
      (
        await fs.stat(
          getSessionTranscriptPersistedIndexCachePathForTest(
            runtimeDir,
            primaryFile,
          ),
        )
      ).isFile(),
    ).toBe(true);
    expect(
      (
        await fs.stat(
          getSessionTranscriptPersistedIndexCachePathForTest(
            runtimeDir,
            secondaryFile,
          ),
        )
      ).isFile(),
    ).toBe(true);
  });

  it('propagates runtime.trusted into createWorkspaceRuntimeSessionService so untrusted services fail closed', async () => {
    const untrustedCwd = path.join(tmpDir, 'svc-untrusted');
    const trustedCwd = path.join(tmpDir, 'svc-trusted');
    await fs.mkdir(untrustedCwd, { recursive: true });
    await fs.mkdir(trustedCwd, { recursive: true });
    const untrustedSid = '44444444-4444-4444-8444-444444444441';
    const trustedSid = '44444444-4444-4444-8444-444444444442';
    await writeSessionTranscript(untrustedCwd, untrustedSid);
    const trustedFile = await writeSessionTranscript(trustedCwd, trustedSid);

    const untrustedRuntime = makeRuntime({
      workspaceId: 'svc-untrusted',
      workspaceCwd: untrustedCwd,
      primary: false,
      trusted: false,
      runtimeBaseDir: runtimeDir,
    });
    const trustedRuntime = makeRuntime({
      workspaceId: 'svc-trusted',
      workspaceCwd: trustedCwd,
      primary: false,
      trusted: true,
      runtimeBaseDir: runtimeDir,
    });
    const cacheDir =
      getSessionTranscriptPersistedIndexCacheDirForTest(runtimeDir);

    const restoreOpts = {
      replay: { kind: 'none' as const },
      includeApiHistory: false,
      includeMetadata: false,
    };

    // Even if a caller passes allowPersistedIndexCache: true, an untrusted
    // runtime must fail closed and never create or populate the cache dir.
    const untrustedService = createWorkspaceRuntimeSessionService(
      untrustedRuntime,
      { allowPersistedIndexCache: true },
    );
    const untrustedProjection = await untrustedService.readRestoreProjection(
      untrustedSid,
      restoreOpts,
    );
    expect(untrustedProjection).toBeDefined();
    await expect(fs.stat(cacheDir)).rejects.toThrow();

    // Positive control: a trusted runtime populates the persisted cache.
    const trustedService = createWorkspaceRuntimeSessionService(trustedRuntime);
    const trustedProjection = await trustedService.readRestoreProjection(
      trustedSid,
      restoreOpts,
    );
    expect(trustedProjection).toBeDefined();
    expect(
      (
        await fs.stat(
          getSessionTranscriptPersistedIndexCachePathForTest(
            runtimeDir,
            trustedFile,
          ),
        )
      ).isFile(),
    ).toBe(true);
  });
});
