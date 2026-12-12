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
  SERVE_ACP_STANDBY_ENV,
} from './acp-standby-controller.js';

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
    expect(
      createServeAcpStandbyPool({
        enabled: false,
        env: {},
        processRegistry: registry,
      }),
    ).toBeUndefined();
    expect(
      createServeAcpStandbyPool({
        enabled: true,
        env: { [SERVE_ACP_STANDBY_ENV]: '0' },
        processRegistry: registry,
      }),
    ).toBeUndefined();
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
