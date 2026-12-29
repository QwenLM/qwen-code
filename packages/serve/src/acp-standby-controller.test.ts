/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import type { StandbyChannelPool } from '@qwen-code/acp-bridge/standbyChannelPool';
import {
  ACP_STANDBY_BOUND_MARKER,
  ACP_STANDBY_READY_MARKER,
  PRIVATE_ACP_STANDBY_TOKEN_ENV,
} from '@qwen-code/acp-bridge/standbyChannelPool';
import { createSpawnChannelFactory } from '@qwen-code/acp-bridge/spawnChannel';
import {
  createServeAcpStandbyPool,
  isServeAcpStandbyEnabled,
  isStandbyRuntimeDirCwdRelative,
  isStandbyWholeCliSandboxConfigured,
  SERVE_ACP_STANDBY_ENV,
} from './acp-standby-controller.js';

// Fault injection for the two standby-directory failure paths. Both wrappers
// delegate to the real implementation unless a test arms an error, so the
// remaining cases in this file keep using the real filesystem.
const fsFaults = vi.hoisted(() => ({
  mkdtempError: undefined as Error | undefined,
  chmodError: undefined as Error | undefined,
  created: [] as string[],
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const mkdtempSync = ((prefix: string, options?: unknown) => {
    if (fsFaults.mkdtempError) throw fsFaults.mkdtempError;
    const dir = actual.mkdtempSync(prefix, options as BufferEncoding);
    fsFaults.created.push(dir);
    return dir;
  }) as typeof actual.mkdtempSync;
  const chmodSync = ((target: fs.PathLike, mode: fs.Mode) => {
    if (fsFaults.chmodError) throw fsFaults.chmodError;
    return actual.chmodSync(target, mode);
  }) as typeof actual.chmodSync;
  return { ...actual, mkdtempSync, chmodSync };
});

describe('isServeAcpStandbyEnabled', () => {
  it('respects explicit enabled flag and QWEN_SERVE_ACP_STANDBY opt-out values', () => {
    expect(isServeAcpStandbyEnabled({ enabled: false, env: {} })).toBe(false);
    expect(isServeAcpStandbyEnabled({ enabled: true, env: {} })).toBe(true);
    for (const off of ['0', 'false', 'FALSE', 'off', 'no']) {
      expect(
        isServeAcpStandbyEnabled({
          enabled: true,
          env: { [SERVE_ACP_STANDBY_ENV]: off },
        }),
      ).toBe(false);
    }
    expect(
      isServeAcpStandbyEnabled({
        enabled: true,
        env: { [SERVE_ACP_STANDBY_ENV]: '1' },
      }),
    ).toBe(true);
  });
});

describe('createServeAcpStandbyPool', () => {
  const tempDirs: string[] = [];
  const pools: StandbyChannelPool[] = [];
  const registries: ProcessRegistry[] = [];

  // Runs even when an assertion aborts a test, so a failed expectation cannot
  // leak a parked child or its neutral standby directory.
  afterEach(async () => {
    for (const pool of pools.splice(0)) {
      await pool.shutdown();
    }
    for (const registry of registries.splice(0)) {
      try {
        await registry.shutdown();
      } catch {
        registry.killAllSync();
      }
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns undefined when disabled without touching disk', () => {
    const registry = new ProcessRegistry();
    registries.push(registry);
    const mk = (o: Partial<Parameters<typeof createServeAcpStandbyPool>[0]>) =>
      createServeAcpStandbyPool({
        enabled: true,
        env: {},
        processRegistry: registry,
        ...o,
      });
    const offEnv = { [SERVE_ACP_STANDBY_ENV]: '0' };
    expect(mk({ enabled: false })).toBeUndefined();
    expect(mk({ enabled: false, standbyOnly: true })).toBeUndefined();
    expect(() => mk({ standbyPoolSize: 0 })).toThrow(RangeError);
    expect(mk({ env: offEnv })).toBeUndefined();
    expect(mk({ standbyOnly: true, env: offEnv })).toBeUndefined();
    const standbyPool = mk({
      standbyOnly: true,
      configuredRuntimeOutputDir: '.relative-runtime',
    });
    expect(standbyPool).toBeDefined();
    pools.push(standbyPool!);
  });

  it('skips pre-warming for a workspace-relative runtime dir instead of parking an unclaimable child', () => {
    const registry = new ProcessRegistry();
    registries.push(registry);
    const diagnostics: Array<{ line: string; level?: string }> = [];
    const onDiagnosticLine = (
      line: string,
      level?: 'info' | 'warn' | 'error',
    ): void => {
      diagnostics.push({ line, level });
    };

    expect(isStandbyRuntimeDirCwdRelative('.qwen-runtime')).toBe(true);
    expect(isStandbyRuntimeDirCwdRelative('nested/dir')).toBe(true);
    expect(isStandbyRuntimeDirCwdRelative('/abs/dir')).toBe(false);
    expect(isStandbyRuntimeDirCwdRelative('~/dir')).toBe(false);
    expect(isStandbyRuntimeDirCwdRelative('~')).toBe(false);
    expect(isStandbyRuntimeDirCwdRelative('~user/dir')).toBe(true);
    expect(isStandbyRuntimeDirCwdRelative('~\\dir')).toBe(false);
    for (const key of ['QWEN_RUNTIME_DIR', 'QWEN_CODE_MEMORY_BASE_DIR']) {
      diagnostics.length = 0;
      expect(
        createServeAcpStandbyPool({
          enabled: true,
          env: { [key]: 'relative/runtime' },
          configuredRuntimeOutputDir: '/abs/dir',
          processRegistry: registry,
          onDiagnosticLine,
        }),
      ).toBeUndefined();
      expect(diagnostics).toContainEqual({
        line: `ACP standby pre-warming disabled: ${key} is workspace-relative, so a pre-warmed child could never be claimed`,
        level: 'info',
      });
    }
    expect(isStandbyRuntimeDirCwdRelative(undefined)).toBe(false);
    expect(isStandbyRuntimeDirCwdRelative('')).toBe(false);

    expect(
      createServeAcpStandbyPool({
        enabled: true,
        env: {},
        configuredRuntimeOutputDir: '.qwen-runtime',
        processRegistry: registry,
        onDiagnosticLine,
      }),
    ).toBeUndefined();
    expect(diagnostics).toContainEqual({
      line: expect.stringContaining('workspace-relative'),
      level: 'info',
    });

    // An absolute user-scope dir is workspace-independent, so pre-warming stays.
    const absolute = createServeAcpStandbyPool({
      enabled: true,
      env: {},
      configuredRuntimeOutputDir: '/abs/dir',
      processRegistry: registry,
    });
    expect(absolute).toBeDefined();
    if (absolute) pools.push(absolute);
  });

  it('skips pre-warming when whole-CLI sandboxing is configured unless already inside SANDBOX', () => {
    const registry = new ProcessRegistry();
    registries.push(registry);
    const diagnostics: Array<{ line: string; level?: string }> = [];
    const onDiagnosticLine = (
      line: string,
      level?: 'info' | 'warn' | 'error',
    ): void => {
      diagnostics.push({ line, level });
    };

    expect(
      isStandbyWholeCliSandboxConfigured({
        configuredSandbox: 'sandbox-exec',
        env: {},
      }),
    ).toBe(true);
    expect(
      isStandbyWholeCliSandboxConfigured({
        configuredSandbox: true,
        env: {},
      }),
    ).toBe(true);
    expect(
      isStandbyWholeCliSandboxConfigured({
        configuredSandbox: false,
        env: { QWEN_SANDBOX: 'sandbox-exec' },
      }),
    ).toBe(true);
    // Explicit QWEN_SANDBOX=false overrides settings tools.sandbox.
    expect(
      isStandbyWholeCliSandboxConfigured({
        configuredSandbox: 'sandbox-exec',
        env: { QWEN_SANDBOX: 'false' },
      }),
    ).toBe(false);
    // Already inside a sandbox: child will not hop again.
    expect(
      isStandbyWholeCliSandboxConfigured({
        configuredSandbox: 'sandbox-exec',
        env: { SANDBOX: 'sandbox-exec' },
      }),
    ).toBe(false);

    expect(
      createServeAcpStandbyPool({
        enabled: true,
        env: {},
        configuredSandbox: 'sandbox-exec',
        processRegistry: registry,
        onDiagnosticLine,
      }),
    ).toBeUndefined();
    expect(diagnostics).toContainEqual({
      line: 'ACP standby pre-warming disabled: whole-CLI sandbox is configured, so a pre-warmed child would re-exec into the sandbox',
      level: 'info',
    });

    diagnostics.length = 0;
    expect(
      createServeAcpStandbyPool({
        enabled: true,
        env: { QWEN_SANDBOX: 'docker' },
        processRegistry: registry,
        onDiagnosticLine,
      }),
    ).toBeUndefined();
    expect(diagnostics).toHaveLength(1);

    const insideSandbox = createServeAcpStandbyPool({
      enabled: true,
      env: { SANDBOX: 'sandbox-exec' },
      configuredSandbox: 'sandbox-exec',
      processRegistry: registry,
    });
    expect(insideSandbox).toBeDefined();
    if (insideSandbox) pools.push(insideSandbox);
  });

  it.skipIf(process.platform === 'win32')(
    'removes the created directory and accounts a failure when chmod throws',
    async () => {
      const registry = new ProcessRegistry();
      registries.push(registry);
      fsFaults.created.length = 0;
      fsFaults.chmodError = new Error('EPERM');
      const diagnostics: Array<{ line: string; level?: string }> = [];
      try {
        const pool = createServeAcpStandbyPool({
          enabled: true,
          env: {},
          processRegistry: registry,
          onDiagnosticLine: (line, level) => diagnostics.push({ line, level }),
          poolOverrides: {
            initialWarmupDelayMs: 5,
            baseBackoffMs: 5,
            maxBackoffMs: 10,
            maxConsecutiveFailures: 2,
          },
        });
        expect(pool).toBeDefined();
        pools.push(pool!);
        pool!.scheduleInitialWarmup();

        // The throw must be accounted (backoff + breaker), not silently ignored.
        await vi.waitFor(() => expect(pool!.snapshot().circuitOpen).toBe(true));
        expect(pool!.snapshot().warmupsFailed).toBe(2);
        expect(diagnostics).toContainEqual({
          line: expect.stringContaining(
            'ACP standby directory permissions unavailable',
          ),
          level: 'warn',
        });
        expect(fsFaults.created.length).toBeGreaterThan(0);
        for (const dir of fsFaults.created) {
          expect(fs.existsSync(dir)).toBe(false);
        }
      } finally {
        fsFaults.chmodError = undefined;
        for (const dir of fsFaults.created.splice(0)) {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
    },
  );

  it('accounts a failure when the standby directory cannot be created at all', async () => {
    const registry = new ProcessRegistry();
    registries.push(registry);
    fsFaults.mkdtempError = new Error('ENOSPC');
    try {
      const pool = createServeAcpStandbyPool({
        enabled: true,
        env: {},
        processRegistry: registry,
        poolOverrides: {
          initialWarmupDelayMs: 5,
          baseBackoffMs: 5,
          maxBackoffMs: 10,
          maxConsecutiveFailures: 2,
        },
      });
      expect(pool).toBeDefined();
      pools.push(pool!);
      pool!.scheduleInitialWarmup();
      await vi.waitFor(() => expect(pool!.snapshot().circuitOpen).toBe(true));
      expect(pool!.snapshot().warmupsFailed).toBe(2);
    } finally {
      fsFaults.mkdtempError = undefined;
    }
  });

  it('recreates a reaped neutral cwd on replenishment and reaches ready again', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ctrl-reap-'));
    tempDirs.push(root);
    const worker = path.join(root, 'worker.cjs');
    fs.writeFileSync(
      worker,
      `
      process.on('SIGTERM', () => process.exit(0));
      const token = process.env[${JSON.stringify(PRIVATE_ACP_STANDBY_TOKEN_ENV)}];
      if (token) {
        process.stdout.write(JSON.stringify({ ${ACP_STANDBY_READY_MARKER}: 1, pid: process.pid }) + '\\n');
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (chunk) => {
          const bind = JSON.parse(chunk);
          process.chdir(bind.cwd);
          process.stdout.write(JSON.stringify({ ${ACP_STANDBY_BOUND_MARKER}: 1 }) + '\\n');
        });
      }
      setInterval(() => {}, 60000);
      `,
      'utf8',
    );
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ctrl-ws-'));
    tempDirs.push(workspace);
    const registry = new ProcessRegistry();
    registries.push(registry);
    let seenStandbyCwd: string | undefined;
    const env = { ...process.env, QWEN_CLI_ENTRY: worker };
    const trackDirectory = (dir: string) => {
      seenStandbyCwd = dir;
      return env;
    };

    const pool = createServeAcpStandbyPool({
      enabled: true,
      env,
      resolveEnv: trackDirectory,
      processRegistry: registry,
      poolOverrides: { initialWarmupDelayMs: 5, replenishDelayMs: 200 },
    });
    expect(pool).toBeDefined();
    pools.push(pool!);
    pool!.scheduleInitialWarmup();
    await vi.waitFor(() => expect(pool!.snapshot().state).toBe('ready'));
    const initialCwd = seenStandbyCwd!;
    const initialPid = pool!.snapshot().pid!;

    const factory = createSpawnChannelFactory({
      processRegistry: registry,
      sourceEnv: env,
      standbyPool: pool,
    });
    const claimed = await factory(workspace);
    expect(claimed.pid).toBe(initialPid);
    await claimed.kill();
    fs.rmSync(initialCwd, { recursive: true, force: true });
    expect(fs.existsSync(initialCwd)).toBe(false);

    await vi.waitFor(
      () => {
        expect(pool!.snapshot().state).toBe('ready');
        expect(pool!.snapshot().pid).not.toBe(initialPid);
        expect(seenStandbyCwd).not.toBe(initialCwd);
      },
      { timeout: 6000 },
    );
    expect(fs.existsSync(seenStandbyCwd!)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(seenStandbyCwd!).mode & 0o777).toBe(0o700);
    }
    expect(pool!.snapshot().claimsSucceeded).toBe(1);
    expect(pool!.snapshot().warmupsFailed).toBe(0);
  });

  it('lazily creates an isolated empty standby cwd on warmup and removes it on shutdown', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ctrl-test-'));
    tempDirs.push(root);
    const worker = path.join(root, 'worker.cjs');
    fs.writeFileSync(
      worker,
      `
      process.on('SIGTERM', () => process.exit(0));
      if (process.env[${JSON.stringify(PRIVATE_ACP_STANDBY_TOKEN_ENV)}]) {
        process.stdout.write(JSON.stringify({ ${ACP_STANDBY_READY_MARKER}: 1, pid: process.pid }) + '\\n');
        setInterval(() => {}, 60000);
      }
      `,
      'utf8',
    );

    const registry = new ProcessRegistry();
    registries.push(registry);
    let seenStandbyCwd: string | undefined;
    const resolveEnv = vi.fn((dir: string) => {
      seenStandbyCwd = dir;
      return {
        ...process.env,
        QWEN_CLI_ENTRY: worker,
      };
    });

    const pool = createServeAcpStandbyPool({
      enabled: true,
      env: process.env,
      resolveEnv,
      processRegistry: registry,
      poolOverrides: {
        initialWarmupDelayMs: 10,
      },
    });
    expect(pool).toBeDefined();
    pools.push(pool!);
    // Directory is NOT created before warmup actually runs.
    expect(resolveEnv).not.toHaveBeenCalled();

    pool!.scheduleInitialWarmup();
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && pool!.snapshot().state !== 'ready') {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(pool!.snapshot().state).toBe('ready');
    expect(seenStandbyCwd).toBeDefined();
    expect(fs.existsSync(seenStandbyCwd!)).toBe(true);
    expect(fs.readdirSync(seenStandbyCwd!)).toEqual([]);

    await pool!.shutdown();
    await registry.shutdown();
    expect(fs.existsSync(seenStandbyCwd!)).toBe(false);
  });

  it('applies the shared childEnvOverrides at warmup so a cold spawn with the same overrides can claim it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ctrl-claim-'));
    tempDirs.push(root);
    const worker = path.join(root, 'worker.cjs');
    // Parked child answers the bind frame, then echoes one JSON-RPC result.
    fs.writeFileSync(
      worker,
      `
      const token = process.env[${JSON.stringify(PRIVATE_ACP_STANDBY_TOKEN_ENV)}];
      delete process.env[${JSON.stringify(PRIVATE_ACP_STANDBY_TOKEN_ENV)}];
      process.on('SIGTERM', () => process.exit(0));
      if (!token) { setInterval(() => {}, 60000); return; }
      process.stdout.write(JSON.stringify({ ${ACP_STANDBY_READY_MARKER}: 1, pid: process.pid }) + '\\n');
      let buf = '';
      process.stdin.on('data', function onBind(chunk) {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\\n');
        if (nl === -1) return;
        process.stdin.removeListener('data', onBind);
        const bind = JSON.parse(buf.slice(0, nl));
        process.chdir(bind.cwd);
        process.stdout.write(JSON.stringify({ ${ACP_STANDBY_BOUND_MARKER}: 1 }) + '\\n');
        const rest = buf.slice(nl + 1);
        if (rest) process.stdin.unshift(Buffer.from(rest, 'utf8'));
        let rpc = '';
        process.stdin.on('data', (c) => {
          rpc += c.toString('utf8');
          const i = rpc.indexOf('\\n');
          if (i === -1) return;
          const msg = JSON.parse(rpc.slice(0, i));
          rpc = rpc.slice(i + 1);
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { pid: process.pid } }) + '\\n');
        });
        process.stdin.resume();
      });
      `,
      'utf8',
    );
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ctrl-ws-'));
    tempDirs.push(workspace);

    const registry = new ProcessRegistry();
    registries.push(registry);
    // An ambient key that the daemon's shared overrides remove for every child.
    const ambientEnv: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_CLI_ENTRY: worker,
      QWEN_SERVE_MCP_BUDGET_MODE: 'off',
    };
    const sharedOverrides = { QWEN_SERVE_MCP_BUDGET_MODE: undefined };

    const pool = createServeAcpStandbyPool({
      enabled: true,
      env: ambientEnv,
      childEnvOverrides: sharedOverrides,
      processRegistry: registry,
      poolOverrides: { initialWarmupDelayMs: 10, replenishDelayMs: 10_000 },
    });
    expect(pool).toBeDefined();
    pools.push(pool!);
    pool!.scheduleInitialWarmup();
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && pool!.snapshot().state !== 'ready') {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(pool!.snapshot().state).toBe('ready');
    const standbyPid = pool!.snapshot().pid;

    const factory = createSpawnChannelFactory({
      processRegistry: registry,
      sourceEnv: ambientEnv,
      standbyPool: pool,
    });
    const channel = await factory(workspace, sharedOverrides);
    expect(channel.pid).toBe(standbyPid);

    await channel.kill();
    await pool!.shutdown();
    await registry.shutdown();
  });
});
