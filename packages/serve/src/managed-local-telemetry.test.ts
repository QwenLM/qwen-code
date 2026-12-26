/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import type { ManagedLocalWebOptions } from './managed-local-web.js';
import {
  mountManagedLocalTelemetry,
  resolveManagedLocalTelemetryDir,
} from './managed-local-telemetry.js';

function createBaseOptions(
  overrides: Partial<ManagedLocalWebOptions> = {},
): ManagedLocalWebOptions {
  return {
    javaUrl: 'http://127.0.0.1:41999',
    signingKey: 'test-signing-key',
    tenantId: 'local',
    actorId: 'local',
    productScope: 'local:test',
    agentId: 'qwen-code',
    ...overrides,
  };
}

describe('mountManagedLocalTelemetry', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not mount telemetry routes without both localOps and dataDirectory', async () => {
    for (const options of [
      createBaseOptions(),
      createBaseOptions({ dataDirectory: '/tmp/qwen-data-only' }),
      createBaseOptions({
        localOps: { startedAt: new Date().toISOString() },
      }),
    ]) {
      const app = express();
      mountManagedLocalTelemetry(app, options);
      const res = await request(app).get(
        '/managed/local/telemetry/sessions/sess-1',
      );
      expect(res.status).toBe(404);
    }
  });

  it('validates sessionId, returns empty aggregate for missing files, refuses symlinks, and aggregates persisted spans', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'qwen-local-tel-route-'));
    dirs.push(dataDir);
    const telemetryDir = resolveManagedLocalTelemetryDir(dataDir);
    await mkdir(telemetryDir, { recursive: true });

    const app = express();
    mountManagedLocalTelemetry(
      app,
      createBaseOptions({
        dataDirectory: dataDir,
        localOps: { startedAt: new Date().toISOString() },
      }),
    );

    const badRes = await request(app).get(
      '/managed/local/telemetry/sessions/bad%24session',
    );
    expect(badRes.status).toBe(400);
    expect(badRes.body).toEqual({ error: 'invalid_session_id' });
    expect(badRes.headers['cache-control']).toBe('no-store');

    const emptyRes = await request(app).get(
      '/managed/local/telemetry/sessions/sess-empty',
    );
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.headers['cache-control']).toBe('no-store');
    expect(emptyRes.body).toMatchObject({
      schemaVersion: 1,
      sessionId: 'sess-empty',
      recordCount: 0,
      truncated: false,
      attempts: [],
      usageHistory: { minutes: [], turns: [], truncated: false },
    });

    const baseMinute = 1_700_000_040_000;
    const lines = [
      JSON.stringify({
        v: 1,
        executionId: 'exec-1',
        sessionId: 'sess-1',
        promptId: 'prompt-1',
        source: 'main',
        model: 'qwen3-coder-plus',
        startedAt: baseMinute + 1_000,
        at: baseMinute + 1_250,
        durationMs: 250,
        ttftMs: 100,
        generationMs: 50,
        outcome: 'success',
        attempt: 1,
        inputTokens: 1_500,
        outputTokens: 75,
        cachedTokens: 900,
      }),
      JSON.stringify({
        v: 1,
        executionId: 'exec-2',
        sessionId: 'sess-1',
        promptId: 'prompt-2',
        source: 'main',
        model: 'qwen3-coder-plus',
        startedAt: baseMinute + 2_000,
        at: baseMinute + 2_100,
        durationMs: 100,
        outcome: 'error',
        attempt: 1,
        errorStatusCode: 429,
        errorType: 'RateLimitError',
      }),
    ].join('\n');
    await writeFile(path.join(telemetryDir, 'sess-1.jsonl'), `${lines}\n`);

    const populated = await request(app).get(
      '/managed/local/telemetry/sessions/sess-1',
    );
    expect(populated.status).toBe(200);
    expect(populated.body.recordCount).toBe(2);
    expect(populated.body.attempts).toHaveLength(2);
    const modelKey = createHash('sha256')
      .update('qwen3-coder-plus')
      .digest('hex');
    expect(populated.body.timingSamplesByModel[modelKey]).toHaveLength(1);
    expect(populated.body.failuresByModel[modelKey]).toEqual({
      byKind: { '429': 1 },
      recent: [{ executionId: 'exec-2', at: baseMinute + 2_100, kind: '429' }],
    });
    expect(populated.body.usageHistory.minutes).toHaveLength(1);
    expect(populated.body.usageHistory.turns).toHaveLength(2);
    expect(populated.body.usageHistory.turns[0]).not.toHaveProperty('tools');
  });

  it.skipIf(process.platform === 'win32')(
    'refuses symlinked session telemetry files',
    async () => {
      const dataDir = await mkdtemp(path.join(tmpdir(), 'qwen-local-tel-sym-'));
      dirs.push(dataDir);
      const telemetryDir = resolveManagedLocalTelemetryDir(dataDir);
      await mkdir(telemetryDir, { recursive: true });
      const outside = path.join(dataDir, 'outside.jsonl');
      await writeFile(
        outside,
        `${JSON.stringify({
          v: 1,
          executionId: 'exec-sym',
          sessionId: 'sess-sym',
          source: 'main',
          model: 'qwen3-coder-plus',
          startedAt: 1_700_000_041_000,
          at: 1_700_000_041_500,
          durationMs: 500,
          outcome: 'success',
        })}\n`,
      );
      const symlinkPath = path.join(telemetryDir, 'sess-sym.jsonl');
      await symlink(outside, symlinkPath);
      expect((await lstat(symlinkPath)).isSymbolicLink()).toBe(true);

      const app = express();
      mountManagedLocalTelemetry(
        app,
        createBaseOptions({
          dataDirectory: dataDir,
          localOps: { startedAt: new Date().toISOString() },
        }),
      );
      const symRes = await request(app).get(
        '/managed/local/telemetry/sessions/sess-sym',
      );
      expect(symRes.status).toBe(200);
      expect(symRes.body.recordCount).toBe(0);
    },
  );

  it('reports truncated telemetry when the session file exceeds the read record cap', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'qwen-local-tel-cap-'));
    dirs.push(dataDir);
    const telemetryDir = resolveManagedLocalTelemetryDir(dataDir);
    await mkdir(telemetryDir, { recursive: true });
    const base = 1_700_000_040_000;
    const lines = Array.from({ length: 1_001 }, (_, i) =>
      JSON.stringify({
        v: 1,
        executionId: `exec-${i}`,
        sessionId: 'sess-large',
        source: 'main',
        model: 'qwen3-coder-plus',
        startedAt: base + i,
        at: base + i + 1,
        durationMs: 1,
        outcome: 'success',
        attempt: 1,
        inputTokens: 100,
        outputTokens: 10,
        ttftMs: 1,
        generationMs: 1,
      }),
    );
    await writeFile(
      path.join(telemetryDir, 'sess-large.jsonl'),
      `${lines.join('\n')}\n`,
    );

    const app = express();
    mountManagedLocalTelemetry(
      app,
      createBaseOptions({
        dataDirectory: dataDir,
        localOps: { startedAt: new Date().toISOString() },
      }),
    );
    const res = await request(app).get(
      '/managed/local/telemetry/sessions/sess-large',
    );
    expect(res.status).toBe(200);
    expect(res.body.recordCount).toBe(1_000);
    expect(res.body.truncated).toBe(true);
    expect(res.body.timingSamplesTruncated).toBe(true);
    expect(res.body.usageHistory.truncated).toBe(true);
  });
});
