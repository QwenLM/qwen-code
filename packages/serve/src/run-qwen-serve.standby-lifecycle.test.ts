/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as settingsRuntime from '@qwen-code/settings/config/settings.js';
import { runQwenServe } from './run-qwen-serve.js';

// Dual-role fake ACP worker:
// - Normal (bound-workspace bridge preheat) child answers `initialize` and
//   handles SIGTERM cleanly so `handle.close()` reflects only the standby path.
// - Standby child (QWEN_CODE_PRIVATE_ACP_STANDBY_TOKEN set) stays in "warming"
//   with no SIGTERM handler, matching a child hit during top-level ESM eval.
const FAKE_ACP_WORKER = `
import readline from 'node:readline';
if (process.env.QWEN_CODE_PRIVATE_ACP_STANDBY_TOKEN) {
  setInterval(() => {}, 1000);
} else {
  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    try {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: {},
            _meta: { 'qwen-code/external-tool-guard-ready': 'required-v1' },
          },
        }) + '\\n');
      } else if (msg.id !== undefined) {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {},
        }) + '\\n');
      }
    } catch {
      // ignore
    }
  });
}
`;

describe('runQwenServe standby lifecycle', () => {
  // Vitest's module runner can leave the daemon loader's concurrent dynamic
  // imports unsettled forever; awaiting the heaviest one first avoids the race.
  // The bundled daemon is unaffected, and the runtime below is still real.
  beforeAll(async () => {
    await import('./server.js');
  }, 120_000);

  const dirs: string[] = [];
  const originalEnv: Record<string, string | undefined> = {};
  const managedEnvKeys = [
    'TMPDIR',
    'QWEN_RUNTIME_DIR',
    'QWEN_SERVE_ACP_STANDBY',
    'QWEN_CLI_ENTRY',
  ] as const;

  function setEnv(
    values: Partial<Record<(typeof managedEnvKeys)[number], string>>,
  ) {
    for (const key of managedEnvKeys) {
      if (!(key in originalEnv)) {
        originalEnv[key] = process.env[key];
      }
      const next = values[key];
      if (next === undefined) delete process.env[key];
      else process.env[key] = next;
    }
  }

  function makeSandbox(prefix: string) {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), prefix)),
    );
    dirs.push(root);
    const workspace = path.join(root, 'ws');
    const tmp = path.join(root, 'tmp');
    const workerScript = path.join(root, 'fake-acp-worker.mjs');
    fs.mkdirSync(workspace);
    fs.mkdirSync(tmp);
    fs.writeFileSync(workerScript, FAKE_ACP_WORKER, 'utf8');
    return { root, workspace, tmp, workerScript };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
      delete originalEnv[key];
    }
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('closes cleanly when shutdown lands while a standby child is still booting without SIGTERM handlers', async () => {
    const { root, workspace, tmp, workerScript } = makeSandbox(
      'qws-standby-boot-stop-',
    );

    setEnv({
      TMPDIR: tmp,
      QWEN_RUNTIME_DIR: root,
      QWEN_SERVE_ACP_STANDBY: '1',
      QWEN_CLI_ENTRY: workerScript,
    });

    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 1,
        serveWebShell: false,
      },
      { preheatBridge: true },
    );

    try {
      // Wait for the warming standby child to spawn (neutral cwd created).
      const deadline = Date.now() + 10_000;
      while (
        fs
          .readdirSync(tmp)
          .filter((name) => name.startsWith('qwen-acp-standby-')).length === 0
      ) {
        if (Date.now() >= deadline) {
          throw new Error('Timed out waiting for warming standby dir');
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      // Give the child a moment to spawn before shutting down mid-boot.
      await new Promise((resolve) => setTimeout(resolve, 150));

      // Sequential pool->registry shutdown must reap the booting standby first
      // so ProcessRegistry.shutdown does not reject on its SIGTERM exit.
      await expect(handle.close()).resolves.toBeUndefined();
      expect(
        fs
          .readdirSync(tmp)
          .filter((name) => name.startsWith('qwen-acp-standby-')),
      ).toEqual([]);
    } finally {
      if (handle.server.listening) {
        await handle.close().catch(() => {});
      }
    }
  }, 30_000);

  it('tolerates a loadSettings throw on the standby runtime-dir probe when pre-warming is enabled', async () => {
    const { root, workspace, tmp, workerScript } = makeSandbox(
      'qws-standby-settings-throw-',
    );

    setEnv({
      TMPDIR: tmp,
      QWEN_RUNTIME_DIR: root,
      QWEN_SERVE_ACP_STANDBY: '1',
      QWEN_CLI_ENTRY: workerScript,
    });

    const originalLoadSettings = settingsRuntime.loadSettings;
    vi.spyOn(settingsRuntime, 'loadSettings').mockImplementation(
      (dir, opts) => {
        if (
          typeof opts === 'object' &&
          opts !== null &&
          opts.skipWorkspaceSettings === true &&
          opts.workspaceTrusted === false
        ) {
          throw new Error('settings unavailable');
        }
        return originalLoadSettings(dir, opts);
      },
    );

    const stderrChunks: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);

    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace,
        maxSessions: 1,
        serveWebShell: false,
      },
      { preheatBridge: true },
    );

    try {
      expect(handle.server.listening).toBe(true);
      expect(stderrChunks.join('')).toContain(
        'user-scope runtime dir unreadable (settings unavailable)',
      );
      // Let bound-workspace preheat finish before closing cleanly.
      await new Promise((resolve) => setTimeout(resolve, 300));
    } finally {
      await handle.close();
    }
  }, 30_000);
});
