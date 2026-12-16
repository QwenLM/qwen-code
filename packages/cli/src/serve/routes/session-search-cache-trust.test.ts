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
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
} from '@qwen-code/qwen-code-core/services/session-scanner.js';
import {
  resetSessionSearchScannerForTesting,
  resetSessionSearchTextBuildForTesting,
  setSessionSearchTextBuildForTesting,
} from '@qwen-code/qwen-code-core/services/session-search-scanner.js';
import { resetSessionSearchTextCacheForTesting } from '@qwen-code/qwen-code-core/services/session-search-text-cache.js';
import { SessionTranscriptReader } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerSessionRoutes } from './session.js';

function makeBridge(): AcpSessionBridge {
  return {
    listSessions: vi.fn(() => []),
    listWorkspaceSessions: vi.fn(() => []),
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

async function writeSearchableSession(
  workspaceCwd: string,
  sessionId: string,
): Promise<void> {
  const reader = new SessionTranscriptReader(workspaceCwd);
  const filePath = reader.getSessionFilePath(sessionId);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const lines = [
    JSON.stringify({
      uuid: 'u1',
      parentUuid: null,
      sessionId,
      timestamp: '2026-12-11T00:00:00.000Z',
      type: 'user',
      cwd: workspaceCwd,
      version: '0.29.9',
      message: { role: 'user', parts: [{ text: 'projection cache probe' }] },
    }),
    JSON.stringify({
      uuid: 'a1',
      parentUuid: 'u1',
      sessionId,
      timestamp: '2026-12-11T00:00:01.000Z',
      type: 'assistant',
      cwd: workspaceCwd,
      version: '0.29.9',
      message: {
        role: 'model',
        parts: [{ text: 'The qdrant projection probe answer.' }],
      },
    }),
  ];
  await fs.writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
}

function detectLocalScannerIgnoringDisableEnv(): boolean {
  const prev = process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
  delete process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
  resetSessionScannerCacheForTesting();
  try {
    return resolveSessionScanner() !== undefined;
  } finally {
    if (prev === undefined)
      delete process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
    else process.env['QWEN_DISABLE_RUST_SESSION_SCAN'] = prev;
    resetSessionScannerCacheForTesting();
  }
}

const hasLocalScanner = detectLocalScannerIgnoringDisableEnv();

describe('GET /workspace/:workspace/sessions/search projection cache trust boundary', () => {
  let tmpRoot: string;
  let runtimeDir: string;
  let primaryCwd: string;
  let secondaryCwd: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-search-cache-trust-'),
    );
    runtimeDir = path.join(tmpRoot, 'runtime');
    primaryCwd = path.join(tmpRoot, 'primary');
    secondaryCwd = path.join(tmpRoot, 'secondary');
    await fs.mkdir(runtimeDir, { recursive: true });
    await fs.mkdir(primaryCwd, { recursive: true });
    await fs.mkdir(secondaryCwd, { recursive: true });
    Storage.setRuntimeBaseDir(runtimeDir);
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SEARCH', '');
    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_FILES', '0');
    vi.stubEnv('QWEN_SESSION_SEARCH_MIN_BYTES', '0');
    resetSessionScannerCacheForTesting();
    setSessionSearchTextBuildForTesting(false);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    Storage.setRuntimeBaseDir(null);
    resetSessionScannerCacheForTesting();
    resetSessionSearchScannerForTesting();
    resetSessionSearchTextCacheForTesting();
    resetSessionSearchTextBuildForTesting();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it.skipIf(!hasLocalScanner)(
    'never creates a search projection cache for an untrusted workspace (with trusted control)',
    async () => {
      const hitId = '550e8400-e29b-41d4-a716-446655440211';
      await writeSearchableSession(secondaryCwd, hitId);
      const cacheRoot = path.join(runtimeDir, 'cache', 'search-text');

      const untrustedApp = makeApp([
        makeRuntime({
          workspaceId: 'primary-id',
          workspaceCwd: primaryCwd,
          primary: true,
          trusted: true,
          runtimeBaseDir: runtimeDir,
        }),
        makeRuntime({
          workspaceId: 'secondary-id',
          workspaceCwd: secondaryCwd,
          primary: false,
          trusted: false,
          runtimeBaseDir: runtimeDir,
        }),
      ]);
      const untrustedRes = await request(untrustedApp).get(
        '/workspace/secondary-id/sessions/search?q=qdrant',
      );
      expect(untrustedRes.status).toBe(200);
      expect(untrustedRes.body.results).toHaveLength(1);
      expect(untrustedRes.body.results[0].snippet).toContain('qdrant');
      await expect(fs.stat(cacheRoot)).rejects.toThrow();

      // Control: the same search on a trusted workspace does create the cache
      // directory, proving the negative assertion above is non-vacuous.
      const trustedApp = makeApp([
        makeRuntime({
          workspaceId: 'primary-id',
          workspaceCwd: primaryCwd,
          primary: true,
          trusted: true,
          runtimeBaseDir: runtimeDir,
        }),
        makeRuntime({
          workspaceId: 'secondary-id',
          workspaceCwd: secondaryCwd,
          primary: false,
          trusted: true,
          runtimeBaseDir: runtimeDir,
        }),
      ]);
      const trustedRes = await request(trustedApp).get(
        '/workspace/secondary-id/sessions/search?q=qdrant',
      );
      expect(trustedRes.status).toBe(200);
      expect((await fs.stat(cacheRoot)).isDirectory()).toBe(true);
    },
  );
});
