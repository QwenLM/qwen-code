/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PRIVATE_ACP_CAPABILITY_ENV,
  PRIVATE_CONVERSATIONS_RUNTIME_ENABLE,
  PRIVATE_CONVERSATIONS_RUNTIME_ENV,
} from '@qwen-code/qwen-code-core';
import {
  EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE,
  EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
  PRIVATE_EXTERNAL_TOOL_GUARD_ENV,
  PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV,
} from '../../externalToolGuard.js';
import { ProcessRegistry } from '../../process-registry.js';
import { createChildHeapPolicy } from '../../child-heap-policy.js';
import { resolveDaemonMemoryBudget } from '../../daemon-memory-budget.js';
import {
  createSpawnChannelFactory,
  createStderrForwarder,
  DAEMON_ACP_NDJSON_LIMITS,
  prepareAcpChildLaunch,
} from '../../spawnChannel.js';
import {
  ACP_STANDBY_BIND_MARKER,
  ACP_STANDBY_BOUND_MARKER,
  ACP_STANDBY_READY_MARKER,
  computeStandbyFingerprint,
  extractStandbyClaimCapabilities,
  PRIVATE_ACP_STANDBY_TOKEN_ENV,
  StandbyChannelPool,
} from '../../standby-channel-pool.js';

const FAKE_ACP_WORKER_SCRIPT = `
const token = process.env[${JSON.stringify(PRIVATE_ACP_STANDBY_TOKEN_ENV)}];
delete process.env[${JSON.stringify(PRIVATE_ACP_STANDBY_TOKEN_ENV)}];
const mode = process.env.FAKE_STANDBY_MODE || 'normal';

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

function runRpcEcho(boundInfo) {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          cwd: process.cwd(),
          pid: process.pid,
          standby: boundInfo !== null,
          boundInfo,
        },
      }) + '\\n');
    }
  });
  process.stdin.resume();
}

if (token) {
  if (mode === 'crash_on_boot') {
    process.exit(1);
  }
  if (mode === 'hang_ready') {
    setInterval(() => {}, 60000);
    return;
  }
  process.stderr.write('standby-boot-stderr\\n');
  process.stdout.write(JSON.stringify({ ${ACP_STANDBY_READY_MARKER}: 1, pid: process.pid }) + '\\n');
  let lineBuf = '';
  process.stdin.on('data', function onFirst(chunk) {
    lineBuf += chunk.toString('utf8');
    const nl = lineBuf.indexOf('\\n');
    if (nl === -1) return;
    process.stdin.removeListener('data', onFirst);
    const first = lineBuf.slice(0, nl);
    const rest = lineBuf.slice(nl + 1);
    const parsed = JSON.parse(first);
    if (mode === 'hang_bind') {
      process.stderr.write('bind-waiting\\n');
      return;
    }
    if (parsed[${JSON.stringify(ACP_STANDBY_BIND_MARKER)}] !== 1 || parsed.token !== token) {
      process.stdout.write(JSON.stringify({ ${ACP_STANDBY_BOUND_MARKER}: 0, error: 'unauthorized_bind' }) + '\\n');
      process.exit(1);
    }
    try {
      process.chdir(parsed.cwd);
    } catch {
      process.stdout.write(JSON.stringify({ ${ACP_STANDBY_BOUND_MARKER}: 0, error: 'chdir_failed' }) + '\\n');
      process.exit(1);
    }
    if (mode === 'coalesce_ack_and_rpc') {
      process.stdout.write(
        JSON.stringify({ ${ACP_STANDBY_BOUND_MARKER}: 1 }) + '\\n' +
        JSON.stringify({ jsonrpc: '2.0', method: 'qwen/early_notice', params: { ok: true } }) + '\\n',
      );
    } else {
      process.stdout.write(JSON.stringify({ ${ACP_STANDBY_BOUND_MARKER}: 1 }) + '\\n');
    }
    process.stderr.write('claimed-stderr\\n');
    if (rest.length > 0) {
      process.stdin.unshift(Buffer.from(rest, 'utf8'));
    }
    runRpcEcho({
      privateParentCapability: parsed.privateParentCapability,
      conversationsRuntime: parsed.conversationsRuntime === true,
      externalToolGuard: parsed.externalToolGuard,
      externalToolGuardProvider: parsed.externalToolGuardProvider,
    });
  });
} else {
  runRpcEcho(null);
}
`;

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('computeStandbyFingerprint & extractStandbyClaimCapabilities', () => {
  it('stays deterministic and ignores only the 5 per-channel private env keys', () => {
    const base = {
      execPath: process.execPath,
      cliEntry: '/fake/cli.js',
      nodeArgs: ['--expose-gc'],
      cliArgs: ['--acp'],
      childEnv: {
        PATH: '/usr/bin',
        HOME: '/tmp/home',
        QWEN_RUNTIME_DIR: '/tmp/home/.qwen',
      },
      pipeLimits: DAEMON_ACP_NDJSON_LIMITS,
    };
    const fp1 = computeStandbyFingerprint(base);
    const fp2 = computeStandbyFingerprint({
      ...base,
      childEnv: {
        ...base.childEnv,
        [PRIVATE_ACP_CAPABILITY_ENV]: 'cap-a',
        [PRIVATE_CONVERSATIONS_RUNTIME_ENV]:
          PRIVATE_CONVERSATIONS_RUNTIME_ENABLE,
        [PRIVATE_EXTERNAL_TOOL_GUARD_ENV]: EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
        [PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV]:
          EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE,
        [PRIVATE_ACP_STANDBY_TOKEN_ENV]: 'standby-token',
      },
    });
    expect(fp1).toBe(fp2);

    expect(
      computeStandbyFingerprint({
        ...base,
        childEnv: { ...base.childEnv, HTTP_PROXY: 'http://127.0.0.1:8080' },
      }),
    ).not.toBe(fp1);
    expect(
      computeStandbyFingerprint({
        ...base,
        cliArgs: ['--acp', '--acp-execution-engine', 'managed'],
      }),
    ).not.toBe(fp1);
    expect(
      computeStandbyFingerprint({
        ...base,
        pipeLimits: { ...DAEMON_ACP_NDJSON_LIMITS, maxQueuedMessages: 128 },
      }),
    ).not.toBe(fp1);
  });

  it('extracts only validated per-channel capabilities', () => {
    expect(
      extractStandbyClaimCapabilities({
        [PRIVATE_ACP_CAPABILITY_ENV]: 'cap-123',
        [PRIVATE_CONVERSATIONS_RUNTIME_ENV]:
          PRIVATE_CONVERSATIONS_RUNTIME_ENABLE,
        [PRIVATE_EXTERNAL_TOOL_GUARD_ENV]: EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
        [PRIVATE_EXTERNAL_TOOL_GUARD_PROVIDER_ENV]:
          EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE,
      }),
    ).toEqual({
      privateParentCapability: 'cap-123',
      conversationsRuntime: true,
      externalToolGuard: EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
      externalToolGuardProvider: EXTERNAL_TOOL_GUARD_PROVIDER_ATTACHED_VALUE,
    });
    expect(
      extractStandbyClaimCapabilities({
        [PRIVATE_CONVERSATIONS_RUNTIME_ENV]: 'bogus',
        [PRIVATE_EXTERNAL_TOOL_GUARD_ENV]: 'bogus',
      }),
    ).toEqual({});
  });
});

describe('StandbyChannelPool & createSpawnChannelFactory integration', () => {
  const tempDirs: string[] = [];
  const pools: StandbyChannelPool[] = [];
  const registries: ProcessRegistry[] = [];

  function makeFixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-standby-test-'));
    tempDirs.push(root);
    const workerScript = path.join(root, 'fake-acp.cjs');
    fs.writeFileSync(workerScript, FAKE_ACP_WORKER_SCRIPT, 'utf8');
    const standbyCwd = path.join(root, 'standby-cwd');
    const workspaceA = path.join(root, 'ws-a');
    const workspaceB = path.join(root, 'ws-b');
    fs.mkdirSync(standbyCwd);
    fs.mkdirSync(workspaceA);
    fs.mkdirSync(workspaceB);
    return {
      root,
      workerScript,
      standbyCwd,
      workspaceA: fs.realpathSync(workspaceA),
      workspaceB: fs.realpathSync(workspaceB),
    };
  }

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

  async function sendRpcAndReadResult(
    channel: Awaited<ReturnType<ReturnType<typeof createSpawnChannelFactory>>>,
  ): Promise<Record<string, unknown>> {
    const writer = channel.stream.writable.getWriter();
    await writer.write({
      jsonrpc: '2.0',
      id: 1,
      method: 'ping',
      params: {},
    });
    writer.releaseLock();

    const reader = channel.stream.readable.getReader();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) throw new Error('stream closed before response');
        if (value && 'id' in value && value.id === 1 && 'result' in value) {
          return value.result as Record<string, unknown>;
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  it('claims a ready standby child, binds cwd and capabilities, switches stderr prefix, and replenishes', async () => {
    const fixture = makeFixture();
    const registry = new ProcessRegistry();
    registries.push(registry);
    const diagLines: string[] = [];

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_CLI_ENTRY: fixture.workerScript,
    };

    const pool = new StandbyChannelPool({
      processRegistry: registry,
      initialWarmupDelayMs: 10,
      replenishDelayMs: 20,
      createStandbyStderrSink: (pid) =>
        createStderrForwarder({
          prefix: `[serve pid=${pid} cwd=<standby>] `,
          onDiagnosticLine: (line) => diagLines.push(line),
        }),
      resolveLaunchSpec: () => {
        const launch = prepareAcpChildLaunch({ sourceEnv: baseEnv });
        return {
          execPath: process.execPath,
          cliEntry: launch.cliEntry,
          nodeArgs: launch.nodeArgs,
          cliArgs: launch.cliArgs,
          childEnv: launch.childEnv,
          standbyCwd: fixture.standbyCwd,
          pipeLimits: DAEMON_ACP_NDJSON_LIMITS,
        };
      },
    });
    pools.push(pool);
    pool.scheduleInitialWarmup();

    await waitForCondition(() => pool.snapshot().state === 'ready');
    const standbyPid = pool.snapshot().pid!;
    expect(standbyPid).toBeGreaterThan(0);

    const factory = createSpawnChannelFactory({
      processRegistry: registry,
      sourceEnv: baseEnv,
      pipeLimits: DAEMON_ACP_NDJSON_LIMITS,
      standbyPool: pool,
      onDiagnosticLine: (line) => diagLines.push(line),
    });

    const channel = await factory(fixture.workspaceA, {
      [PRIVATE_ACP_CAPABILITY_ENV]: 'fresh-cap-aaa',
      [PRIVATE_EXTERNAL_TOOL_GUARD_ENV]: EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
    });

    expect(channel.pid).toBe(standbyPid);
    const result = await sendRpcAndReadResult(channel);
    expect(result['standby']).toBe(true);
    expect(result['cwd']).toBe(fixture.workspaceA);
    expect(result['boundInfo']).toEqual({
      privateParentCapability: 'fresh-cap-aaa',
      conversationsRuntime: false,
      externalToolGuard: EXTERNAL_TOOL_GUARD_REQUIRED_VALUE,
    });

    await waitForCondition(() =>
      diagLines.some((line) =>
        line.includes(`cwd=${fixture.workspaceA}] claimed-stderr`),
      ),
    );
    expect(
      diagLines.some((line) =>
        line.includes('cwd=<standby>] standby-boot-stderr'),
      ),
    ).toBe(true);

    // Replenishment should warm a fresh standby with a different PID.
    await waitForCondition(
      () =>
        pool.snapshot().state === 'ready' && pool.snapshot().pid !== standbyPid,
    );
    expect(pool.snapshot().claimsSucceeded).toBe(1);

    await channel.kill();
  });

  it('preserves coalesced post-ack stdout frames without losing bytes', async () => {
    const fixture = makeFixture();
    const registry = new ProcessRegistry();
    registries.push(registry);

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_CLI_ENTRY: fixture.workerScript,
      FAKE_STANDBY_MODE: 'coalesce_ack_and_rpc',
    };

    const pool = new StandbyChannelPool({
      processRegistry: registry,
      initialWarmupDelayMs: 5,
      replenishDelayMs: 10_000,
      resolveLaunchSpec: () => {
        const launch = prepareAcpChildLaunch({ sourceEnv: baseEnv });
        return {
          execPath: process.execPath,
          cliEntry: launch.cliEntry,
          nodeArgs: launch.nodeArgs,
          cliArgs: launch.cliArgs,
          childEnv: launch.childEnv,
          standbyCwd: fixture.standbyCwd,
        };
      },
    });
    pools.push(pool);
    pool.scheduleInitialWarmup();
    await waitForCondition(() => pool.snapshot().state === 'ready');

    const factory = createSpawnChannelFactory({
      processRegistry: registry,
      sourceEnv: baseEnv,
      standbyPool: pool,
    });
    const channel = await factory(fixture.workspaceA);
    const reader = channel.stream.readable.getReader();
    const first = await reader.read();
    reader.releaseLock();
    expect(first.done).toBe(false);
    expect(first.value).toEqual({
      jsonrpc: '2.0',
      method: 'qwen/early_notice',
      params: { ok: true },
    });
    await channel.kill();
  });

  it('claims only when warmup applied the same shared childEnvOverrides as the cold spawn', async () => {
    const fixture = makeFixture();
    const registry = new ProcessRegistry();
    registries.push(registry);

    // The daemon's own environment can carry a key that the shared overrides
    // explicitly remove for every child. Warmup must apply the same overrides,
    // otherwise the fingerprints never agree and standby is a dead switch.
    const ambientEnv: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_CLI_ENTRY: fixture.workerScript,
      QWEN_SERVE_MCP_BUDGET_MODE: 'off',
    };
    const sharedOverrides = { QWEN_SERVE_MCP_BUDGET_MODE: undefined };

    const pool = new StandbyChannelPool({
      processRegistry: registry,
      initialWarmupDelayMs: 5,
      replenishDelayMs: 10_000,
      resolveLaunchSpec: () => {
        const launch = prepareAcpChildLaunch({
          sourceEnv: ambientEnv,
          childEnvOverrides: sharedOverrides,
        });
        return {
          execPath: process.execPath,
          cliEntry: launch.cliEntry,
          nodeArgs: launch.nodeArgs,
          cliArgs: launch.cliArgs,
          childEnv: launch.childEnv,
          standbyCwd: fixture.standbyCwd,
        };
      },
    });
    pools.push(pool);
    pool.scheduleInitialWarmup();
    await waitForCondition(() => pool.snapshot().state === 'ready');
    const standbyPid = pool.snapshot().pid!;

    const matchingFactory = createSpawnChannelFactory({
      processRegistry: registry,
      sourceEnv: ambientEnv,
      standbyPool: pool,
    });
    const claimed = await matchingFactory(fixture.workspaceA, sharedOverrides);
    expect(claimed.pid).toBe(standbyPid);
    expect((await sendRpcAndReadResult(claimed))['standby']).toBe(true);
    await claimed.kill();

    // Negative arm: a standby warmed WITHOUT the shared overrides must not be
    // claimed by a spawn that applies them.
    const unoverriddenPool = new StandbyChannelPool({
      processRegistry: registry,
      initialWarmupDelayMs: 5,
      replenishDelayMs: 10_000,
      resolveLaunchSpec: () => {
        const launch = prepareAcpChildLaunch({ sourceEnv: ambientEnv });
        return {
          execPath: process.execPath,
          cliEntry: launch.cliEntry,
          nodeArgs: launch.nodeArgs,
          cliArgs: launch.cliArgs,
          childEnv: launch.childEnv,
          standbyCwd: fixture.standbyCwd,
        };
      },
    });
    pools.push(unoverriddenPool);
    unoverriddenPool.scheduleInitialWarmup();
    await waitForCondition(() => unoverriddenPool.snapshot().state === 'ready');
    const unoverriddenPid = unoverriddenPool.snapshot().pid!;

    const unoverriddenFactory = createSpawnChannelFactory({
      processRegistry: registry,
      sourceEnv: ambientEnv,
      standbyPool: unoverriddenPool,
    });
    const cold = await unoverriddenFactory(fixture.workspaceB, sharedOverrides);
    expect(cold.pid).not.toBe(unoverriddenPid);
    expect((await sendRpcAndReadResult(cold))['standby']).toBe(false);
    expect(unoverriddenPool.snapshot().pid).toBe(unoverriddenPid);
    expect(unoverriddenPool.snapshot().claimsMissed).toBe(1);
    await cold.kill();
  });

  it('falls back to cold spawn on env mismatch without consuming the standby', async () => {
    const fixture = makeFixture();
    const registry = new ProcessRegistry();
    registries.push(registry);

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_CLI_ENTRY: fixture.workerScript,
    };

    const diagnostics: Array<{ line: string; level?: string }> = [];
    const pool = new StandbyChannelPool({
      processRegistry: registry,
      initialWarmupDelayMs: 5,
      onDiagnosticLine: (line, level) => diagnostics.push({ line, level }),
      resolveLaunchSpec: () => {
        const launch = prepareAcpChildLaunch({ sourceEnv: baseEnv });
        return {
          execPath: process.execPath,
          cliEntry: launch.cliEntry,
          nodeArgs: launch.nodeArgs,
          cliArgs: launch.cliArgs,
          childEnv: launch.childEnv,
          standbyCwd: fixture.standbyCwd,
        };
      },
    });
    pools.push(pool);
    pool.scheduleInitialWarmup();
    await waitForCondition(() => pool.snapshot().state === 'ready');
    const standbyPid = pool.snapshot().pid!;

    const mismatchedFactory = createSpawnChannelFactory({
      processRegistry: registry,
      sourceEnv: { ...baseEnv, CUSTOM_WORKSPACE_SECRET: 'ws-only' },
      standbyPool: pool,
    });

    const channel = await mismatchedFactory(fixture.workspaceB);
    expect(channel.pid).not.toBe(standbyPid);
    const result = await sendRpcAndReadResult(channel);
    expect(result['standby']).toBe(false);
    expect(result['cwd']).toBe(fixture.workspaceB);
    expect(pool.snapshot().state).toBe('ready');
    expect(pool.snapshot().pid).toBe(standbyPid);
    expect(diagnostics).toContainEqual({
      line: expect.stringContaining('fingerprint mismatch'),
      level: 'info',
    });

    await channel.kill();
  });

  it('allows only one winner when concurrent cold starts race the single standby slot', async () => {
    const fixture = makeFixture();
    const registry = new ProcessRegistry();
    registries.push(registry);

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_CLI_ENTRY: fixture.workerScript,
    };

    const pool = new StandbyChannelPool({
      processRegistry: registry,
      initialWarmupDelayMs: 5,
      replenishDelayMs: 10_000,
      resolveLaunchSpec: () => {
        const launch = prepareAcpChildLaunch({ sourceEnv: baseEnv });
        return {
          execPath: process.execPath,
          cliEntry: launch.cliEntry,
          nodeArgs: launch.nodeArgs,
          cliArgs: launch.cliArgs,
          childEnv: launch.childEnv,
          standbyCwd: fixture.standbyCwd,
        };
      },
    });
    pools.push(pool);
    pool.scheduleInitialWarmup();
    await waitForCondition(() => pool.snapshot().state === 'ready');
    const standbyPid = pool.snapshot().pid!;

    const factory = createSpawnChannelFactory({
      processRegistry: registry,
      sourceEnv: baseEnv,
      standbyPool: pool,
    });

    const [chA, chB] = await Promise.all([
      factory(fixture.workspaceA),
      factory(fixture.workspaceB),
    ]);

    expect(chA.pid).not.toBe(chB.pid);
    expect([chA.pid, chB.pid]).toContain(standbyPid);
    const [resA, resB] = await Promise.all([
      sendRpcAndReadResult(chA),
      sendRpcAndReadResult(chB),
    ]);
    expect([resA['standby'], resB['standby']].sort()).toEqual([false, true]);
    expect(resA['cwd']).toBe(fixture.workspaceA);
    expect(resB['cwd']).toBe(fixture.workspaceB);

    await Promise.all([chA.kill(), chB.kill()]);
  });

  it('evicts standby before reclaiming live workspaces under childHeapPolicy admission', async () => {
    const fixture = makeFixture();
    const registry = new ProcessRegistry();
    registries.push(registry);

    const policy = createChildHeapPolicy({
      budget: resolveDaemonMemoryBudget({
        budgetMb: 1_536,
        availableMemoryMb: 4_096,
      }),
      mode: 'admit',
    });
    expect(policy.snapshot().maxConcurrentChildren).toBe(2);

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_CLI_ENTRY: fixture.workerScript,
    };

    const pool = new StandbyChannelPool({
      processRegistry: registry,
      childHeapPolicy: policy,
      initialWarmupDelayMs: 5,
      replenishDelayMs: 10_000,
      resolveLaunchSpec: () => {
        const launch = prepareAcpChildLaunch({ sourceEnv: baseEnv });
        return {
          execPath: process.execPath,
          cliEntry: launch.cliEntry,
          nodeArgs: launch.nodeArgs,
          cliArgs: launch.cliArgs,
          childEnv: launch.childEnv,
          standbyCwd: fixture.standbyCwd,
        };
      },
    });
    pools.push(pool);
    pool.scheduleInitialWarmup();
    await waitForCondition(() => pool.snapshot().state === 'ready');

    const reclaimIdleChild = vi.fn(async () => {});
    // First spawn uses one live slot (mismatched env so standby stays parked).
    const liveFactoryA = createSpawnChannelFactory({
      processRegistry: registry,
      childHeapPolicy: policy,
      sourceEnv: { ...baseEnv, WS_ENV: 'a' },
      reclaimIdleChild,
      standbyPool: pool,
    });
    const chA = await liveFactoryA(fixture.workspaceA);
    expect(registry.committedProcessCount).toBe(2); // chA + standby

    // Second incompatible spawn hits maxConcurrentChildren=2: must evict standby
    // FIRST without calling reclaimIdleChild on live workspaces.
    const liveFactoryB = createSpawnChannelFactory({
      processRegistry: registry,
      childHeapPolicy: policy,
      sourceEnv: { ...baseEnv, WS_ENV: 'b' },
      reclaimIdleChild,
      standbyPool: pool,
    });
    const chB = await liveFactoryB(fixture.workspaceB);
    expect(reclaimIdleChild).not.toHaveBeenCalled();
    expect(pool.snapshot().state).toBe('idle');
    expect(pool.snapshot().evictions).toBe(1);
    expect(registry.committedProcessCount).toBe(2);

    const [resA, resB] = await Promise.all([
      sendRpcAndReadResult(chA),
      sendRpcAndReadResult(chB),
    ]);
    expect(resA['cwd']).toBe(fixture.workspaceA);
    expect(resB['cwd']).toBe(fixture.workspaceB);

    await Promise.all([chA.kill(), chB.kill()]);
  });

  it('skips standby warmup when childHeapPolicy models maxConcurrentChildren <= 1', async () => {
    const fixture = makeFixture();
    const registry = new ProcessRegistry();
    registries.push(registry);

    const tightPolicy = createChildHeapPolicy({
      budget: resolveDaemonMemoryBudget({
        budgetMb: 1_024,
        availableMemoryMb: 2_048,
      }),
      mode: 'admit',
    });
    expect(tightPolicy.snapshot().maxConcurrentChildren).toBe(1);

    const pool = new StandbyChannelPool({
      processRegistry: registry,
      childHeapPolicy: tightPolicy,
      initialWarmupDelayMs: 5,
      resolveLaunchSpec: () => {
        const launch = prepareAcpChildLaunch({
          sourceEnv: { ...process.env, QWEN_CLI_ENTRY: fixture.workerScript },
        });
        return {
          execPath: process.execPath,
          cliEntry: launch.cliEntry,
          nodeArgs: launch.nodeArgs,
          cliArgs: launch.cliArgs,
          childEnv: launch.childEnv,
          standbyCwd: fixture.standbyCwd,
        };
      },
    });
    pools.push(pool);
    pool.scheduleInitialWarmup();
    await new Promise((r) => setTimeout(r, 80));
    expect(pool.snapshot().state).toBe('idle');
    expect(pool.snapshot().warmupsStarted).toBe(0);
    expect(registry.committedProcessCount).toBe(0);
  });

  it('opens circuit breaker after repeated warmup crashes and recovers on cold spawn success', async () => {
    const fixture = makeFixture();
    const registry = new ProcessRegistry();
    registries.push(registry);
    let broken = true;

    const pool = new StandbyChannelPool({
      processRegistry: registry,
      initialWarmupDelayMs: 5,
      replenishDelayMs: 10,
      baseBackoffMs: 10,
      maxBackoffMs: 20,
      maxConsecutiveFailures: 2,
      resolveLaunchSpec: () => {
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          QWEN_CLI_ENTRY: fixture.workerScript,
          ...(broken ? { FAKE_STANDBY_MODE: 'crash_on_boot' } : {}),
        };
        const launch = prepareAcpChildLaunch({ sourceEnv: env });
        return {
          execPath: process.execPath,
          cliEntry: launch.cliEntry,
          nodeArgs: launch.nodeArgs,
          cliArgs: launch.cliArgs,
          childEnv: launch.childEnv,
          standbyCwd: fixture.standbyCwd,
        };
      },
    });
    pools.push(pool);
    pool.scheduleInitialWarmup();

    await waitForCondition(() => pool.snapshot().circuitOpen);
    expect(pool.snapshot().warmupsFailed).toBe(2);
    const failedCountBefore = pool.snapshot().warmupsStarted;
    await new Promise((r) => setTimeout(r, 80));
    expect(pool.snapshot().warmupsStarted).toBe(failedCountBefore);

    // Fix child boot and notify cold spawn success -> breaker resets and warms up.
    broken = false;
    pool.notifyColdSpawnSucceeded();
    await waitForCondition(() => pool.snapshot().state === 'ready');
    expect(pool.snapshot().circuitOpen).toBe(false);
  });

  it('auto-evicts idle standby after idleTtlMs and cleans up on shutdown/killAllSync', async () => {
    const fixture = makeFixture();
    const registry = new ProcessRegistry();
    registries.push(registry);
    const onDispose = vi.fn();

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_CLI_ENTRY: fixture.workerScript,
    };

    const pool = new StandbyChannelPool({
      processRegistry: registry,
      initialWarmupDelayMs: 5,
      idleTtlMs: 80,
      onDispose,
      resolveLaunchSpec: () => {
        const launch = prepareAcpChildLaunch({ sourceEnv: baseEnv });
        return {
          execPath: process.execPath,
          cliEntry: launch.cliEntry,
          nodeArgs: launch.nodeArgs,
          cliArgs: launch.cliArgs,
          childEnv: launch.childEnv,
          standbyCwd: fixture.standbyCwd,
        };
      },
    });
    pools.push(pool);
    pool.scheduleInitialWarmup();
    await waitForCondition(() => pool.snapshot().state === 'ready');
    const ttlPid = pool.snapshot().pid!;

    await waitForCondition(
      () => pool.snapshot().state === 'idle' && !isPidAlive(ttlPid),
    );
    expect(pool.snapshot().evictions).toBe(1);

    await pool.shutdown();
    expect(pool.snapshot().state).toBe('disposed');
    expect(onDispose).toHaveBeenCalledTimes(1);
  });

  it('falls back cleanly when bind times out and terminates the hung standby', async () => {
    const fixture = makeFixture();
    const registry = new ProcessRegistry();
    registries.push(registry);

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_CLI_ENTRY: fixture.workerScript,
      FAKE_STANDBY_MODE: 'hang_bind',
    };

    const pool = new StandbyChannelPool({
      processRegistry: registry,
      initialWarmupDelayMs: 5,
      claimTimeoutMs: 120,
      replenishDelayMs: 10_000,
      resolveLaunchSpec: () => {
        const launch = prepareAcpChildLaunch({ sourceEnv: baseEnv });
        return {
          execPath: process.execPath,
          cliEntry: launch.cliEntry,
          nodeArgs: launch.nodeArgs,
          cliArgs: launch.cliArgs,
          childEnv: launch.childEnv,
          standbyCwd: fixture.standbyCwd,
        };
      },
    });
    pools.push(pool);
    pool.scheduleInitialWarmup();
    await waitForCondition(() => pool.snapshot().state === 'ready');
    const hungPid = pool.snapshot().pid!;

    const factory = createSpawnChannelFactory({
      processRegistry: registry,
      sourceEnv: baseEnv,
      standbyPool: pool,
    });
    const channel = await factory(fixture.workspaceA);
    expect(channel.pid).not.toBe(hungPid);
    const result = await sendRpcAndReadResult(channel);
    expect(result['standby']).toBe(false);
    await waitForCondition(() => !isPidAlive(hungPid));
    await channel.kill();
  });

  it('releases a failed claim before admission admits the fallback spawn', async () => {
    const fixture = makeFixture();
    const registry = new ProcessRegistry();
    registries.push(registry);
    const policy = createChildHeapPolicy({
      budget: resolveDaemonMemoryBudget({
        budgetMb: 1_536,
        availableMemoryMb: 4_096,
      }),
      mode: 'admit',
    });
    expect(policy.snapshot().maxConcurrentChildren).toBe(2);
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_CLI_ENTRY: fixture.workerScript,
      FAKE_STANDBY_MODE: 'hang_bind',
    };
    const spec = () => {
      const launch = prepareAcpChildLaunch({ sourceEnv: baseEnv });
      return {
        execPath: process.execPath,
        cliEntry: launch.cliEntry,
        nodeArgs: launch.nodeArgs,
        cliArgs: launch.cliArgs,
        childEnv: launch.childEnv,
        standbyCwd: fixture.standbyCwd,
      };
    };
    const pool = new StandbyChannelPool({
      processRegistry: registry,
      childHeapPolicy: policy,
      initialWarmupDelayMs: 5,
      claimTimeoutMs: 100,
      replenishDelayMs: 10_000,
      resolveLaunchSpec: spec,
    });
    pools.push(pool);
    pool.scheduleInitialWarmup();
    await waitForCondition(() => pool.snapshot().state === 'ready');
    const hungPid = pool.snapshot().pid!;

    const liveFactory = createSpawnChannelFactory({
      processRegistry: registry,
      childHeapPolicy: policy,
      sourceEnv: { ...baseEnv, WS_ENV: 'live' },
      standbyPool: pool,
    });
    const live = await liveFactory(fixture.workspaceA);
    expect(registry.committedProcessCount).toBe(2);

    const factory = createSpawnChannelFactory({
      processRegistry: registry,
      childHeapPolicy: policy,
      sourceEnv: {
        ...baseEnv,
      },
      standbyPool: pool,
    });
    const channel = await factory(fixture.workspaceB);
    expect(channel.pid).not.toBe(hungPid);
    expect(registry.committedProcessCount).toBe(2);
    const result = await sendRpcAndReadResult(channel);
    expect(result['standby']).toBe(false);
    expect(result['cwd']).toBe(fixture.workspaceB);
    await Promise.all([channel.kill(), live.kill()]);
  });

  it('keeps per-request bad-cwd claims out of the global breaker', async () => {
    const fixture = makeFixture();
    const registry = new ProcessRegistry();
    registries.push(registry);
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_CLI_ENTRY: fixture.workerScript,
    };
    const spec = () => {
      const launch = prepareAcpChildLaunch({ sourceEnv: baseEnv });
      return {
        execPath: process.execPath,
        cliEntry: launch.cliEntry,
        nodeArgs: launch.nodeArgs,
        cliArgs: launch.cliArgs,
        childEnv: launch.childEnv,
        standbyCwd: fixture.standbyCwd,
      };
    };
    const pool = new StandbyChannelPool({
      processRegistry: registry,
      initialWarmupDelayMs: 5,
      replenishDelayMs: 10,
      maxConsecutiveFailures: 3,
      resolveLaunchSpec: spec,
    });
    pools.push(pool);

    const fingerprint = computeStandbyFingerprint({
      execPath: process.execPath,
      cliEntry: spec().cliEntry,
      nodeArgs: spec().nodeArgs,
      cliArgs: spec().cliArgs,
      childEnv: spec().childEnv,
    });
    const missingCwd = path.join(fixture.root, 'does-not-exist');
    for (let i = 0; i < 4; i++) {
      pool.scheduleInitialWarmup();
      await waitForCondition(() => pool.snapshot().state === 'ready');
      const claimed = await pool.tryClaim({
        fingerprint,
        workspaceCwd: missingCwd,
        capabilities: {},
      });
      expect(claimed).toBeUndefined();
      // A bad client cwd is per-request: it must never disable pre-warming
      // for every other workspace.
      expect(pool.snapshot().circuitOpen).toBe(false);
    }
  });

  it('accounts a throwing launch-spec resolver as a warmup failure and opens the breaker', async () => {
    const registry = new ProcessRegistry();
    registries.push(registry);
    const diagnostics: string[] = [];
    const pool = new StandbyChannelPool({
      processRegistry: registry,
      initialWarmupDelayMs: 5,
      baseBackoffMs: 5,
      maxBackoffMs: 10,
      maxConsecutiveFailures: 2,
      onDiagnosticLine: (line) => diagnostics.push(line),
      resolveLaunchSpec: () => {
        throw new Error('malformed settings');
      },
    });
    pools.push(pool);
    pool.scheduleInitialWarmup();
    await waitForCondition(() => pool.snapshot().circuitOpen);
    expect(pool.snapshot().warmupsFailed).toBe(2);
    expect(
      diagnostics.some((line) => line.includes('malformed settings')),
    ).toBe(true);
    expect(registry.committedProcessCount).toBe(0);
  });

  it('reaps the tracked child and accounts a failure when the stderr-sink factory throws', async () => {
    const fixture = makeFixture();
    const registry = new ProcessRegistry();
    registries.push(registry);
    const diagnostics: string[] = [];
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_CLI_ENTRY: fixture.workerScript,
    };
    const pool = new StandbyChannelPool({
      processRegistry: registry,
      initialWarmupDelayMs: 5,
      baseBackoffMs: 5,
      maxBackoffMs: 10,
      maxConsecutiveFailures: 2,
      onDiagnosticLine: (line) => diagnostics.push(line),
      createStandbyStderrSink: () => {
        throw new Error('sink unavailable');
      },
      resolveLaunchSpec: () => {
        const launch = prepareAcpChildLaunch({ sourceEnv: baseEnv });
        return {
          execPath: process.execPath,
          cliEntry: launch.cliEntry,
          nodeArgs: launch.nodeArgs,
          cliArgs: launch.cliArgs,
          childEnv: launch.childEnv,
          standbyCwd: fixture.standbyCwd,
        };
      },
    });
    pools.push(pool);
    pool.scheduleInitialWarmup();

    await waitForCondition(() => pool.snapshot().circuitOpen);
    expect(pool.snapshot().warmupsFailed).toBe(2);
    // The attached child must not survive as an unreachable admission slot.
    expect(registry.committedProcessCount).toBe(0);
    expect(diagnostics.some((line) => line.includes('sink unavailable'))).toBe(
      true,
    );
  });

  it('rate-limits breaker recovery probes so an unclaimable standby is not retried per cold spawn', async () => {
    const fixture = makeFixture();
    const registry = new ProcessRegistry();
    registries.push(registry);
    const pool = new StandbyChannelPool({
      processRegistry: registry,
      initialWarmupDelayMs: 5,
      replenishDelayMs: 5,
      baseBackoffMs: 5,
      maxBackoffMs: 10,
      maxConsecutiveFailures: 2,
      recoveryProbeCooldownMs: 60_000,
      resolveLaunchSpec: () => {
        const launch = prepareAcpChildLaunch({
          sourceEnv: {
            ...process.env,
            QWEN_CLI_ENTRY: fixture.workerScript,
            FAKE_STANDBY_MODE: 'crash_on_boot',
          },
        });
        return {
          execPath: process.execPath,
          cliEntry: launch.cliEntry,
          nodeArgs: launch.nodeArgs,
          cliArgs: launch.cliArgs,
          childEnv: launch.childEnv,
          standbyCwd: fixture.standbyCwd,
        };
      },
    });
    pools.push(pool);
    pool.scheduleInitialWarmup();
    await waitForCondition(() => pool.snapshot().circuitOpen);

    // First cold spawn arms one recovery probe; it fails and re-opens.
    pool.notifyColdSpawnSucceeded();
    await waitForCondition(() => pool.snapshot().circuitOpen);
    const startedAfterProbe = pool.snapshot().warmupsStarted;

    // Session traffic must not keep re-arming inside the cooldown window.
    for (let i = 0; i < 10; i++) {
      pool.notifyColdSpawnSucceeded();
    }
    await new Promise((r) => setTimeout(r, 120));
    expect(pool.snapshot().warmupsStarted).toBe(startedAfterProbe);
    expect(pool.snapshot().circuitOpen).toBe(true);
  });

  it('rate-limits recovery before the breaker opens, so session traffic cannot restart the backoff ladder', async () => {
    const fixture = makeFixture();
    const registry = new ProcessRegistry();
    registries.push(registry);
    const pool = new StandbyChannelPool({
      processRegistry: registry,
      initialWarmupDelayMs: 5,
      replenishDelayMs: 5,
      baseBackoffMs: 5,
      maxBackoffMs: 10,
      maxConsecutiveFailures: 4,
      recoveryProbeCooldownMs: 60_000,
      resolveLaunchSpec: () => {
        const launch = prepareAcpChildLaunch({
          sourceEnv: {
            ...process.env,
            QWEN_CLI_ENTRY: fixture.workerScript,
            FAKE_STANDBY_MODE: 'crash_on_boot',
          },
        });
        return {
          execPath: process.execPath,
          cliEntry: launch.cliEntry,
          nodeArgs: launch.nodeArgs,
          cliArgs: launch.cliArgs,
          childEnv: launch.childEnv,
          standbyCwd: fixture.standbyCwd,
        };
      },
    });
    pools.push(pool);
    pool.scheduleInitialWarmup();
    await waitForCondition(() => pool.snapshot().warmupsFailed >= 1);

    // Sessions keep arriving while warmup keeps failing. Before the breaker
    // opens there is always a pending backoff timer, so the harm is not extra
    // warmups but the counter reset: it must not keep restarting the ladder.
    const deadline = Date.now() + 3000;
    while (!pool.snapshot().circuitOpen && Date.now() < deadline) {
      pool.notifyColdSpawnSucceeded();
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(pool.snapshot().circuitOpen).toBe(true);
  });

  it('killAllSync reaps a ready standby synchronously and invokes onDispose', async () => {
    const fixture = makeFixture();
    const registry = new ProcessRegistry();
    registries.push(registry);
    const onDispose = vi.fn();
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_CLI_ENTRY: fixture.workerScript,
    };
    const pool = new StandbyChannelPool({
      processRegistry: registry,
      initialWarmupDelayMs: 5,
      onDispose,
      resolveLaunchSpec: () => {
        const launch = prepareAcpChildLaunch({ sourceEnv: baseEnv });
        return {
          execPath: process.execPath,
          cliEntry: launch.cliEntry,
          nodeArgs: launch.nodeArgs,
          cliArgs: launch.cliArgs,
          childEnv: launch.childEnv,
          standbyCwd: fixture.standbyCwd,
        };
      },
    });
    pools.push(pool);
    pool.scheduleInitialWarmup();
    await waitForCondition(() => pool.snapshot().state === 'ready');
    const pid = pool.snapshot().pid!;

    pool.killAllSync();
    expect(pool.snapshot().state).toBe('disposed');
    expect(onDispose).toHaveBeenCalledTimes(1);
    await waitForCondition(() => !isPidAlive(pid));
    expect(registry.committedProcessCount).toBe(0);
  });

  it('reaps a still-booting standby before ProcessRegistry.shutdown runs and waits across concurrent shutdown calls', async () => {
    const fixture = makeFixture();
    // Script that never installs a SIGTERM handler and never emits ready,
    // mimicking a replacement standby child hit during top-level ESM evaluation.
    const bootingScript = path.join(
      path.dirname(fixture.workerScript),
      'slow-boot-worker.mjs',
    );
    fs.writeFileSync(bootingScript, 'setInterval(() => {}, 1000);\n', 'utf8');
    const registry = new ProcessRegistry();
    registries.push(registry);
    const onDispose = vi.fn();
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_CLI_ENTRY: bootingScript,
    };
    const pool = new StandbyChannelPool({
      processRegistry: registry,
      initialWarmupDelayMs: 5,
      readyTimeoutMs: 10_000,
      onDispose,
      resolveLaunchSpec: () => {
        const launch = prepareAcpChildLaunch({ sourceEnv: baseEnv });
        return {
          execPath: process.execPath,
          cliEntry: launch.cliEntry,
          nodeArgs: launch.nodeArgs,
          cliArgs: launch.cliArgs,
          childEnv: launch.childEnv,
          standbyCwd: fixture.standbyCwd,
        };
      },
    });
    pools.push(pool);
    pool.scheduleInitialWarmup();
    await waitForCondition(() => pool.snapshot().state === 'warming');
    const pid = pool.snapshot().pid!;
    expect(registry.committedProcessCount).toBe(1);

    // A second concurrent shutdown caller must await the same in-flight
    // shutdown rather than returning immediately while the child is still live.
    const firstShutdown = pool.shutdown();
    const secondShutdown = pool.shutdown();
    await secondShutdown;
    expect(registry.committedProcessCount).toBe(0);
    await firstShutdown;
    expect(isPidAlive(pid)).toBe(false);
    expect(onDispose).toHaveBeenCalledTimes(1);

    // Registry shutdown afterwards must see zero remaining standby children
    // and resolve cleanly without an unclean-SIGTERM AggregateError.
    await expect(registry.shutdown()).resolves.toBeUndefined();
  });

  it.each(['shutdown', 'killAllSync'] as const)(
    'reaps a claim awaiting a bind ack during %s',
    async (method) => {
      const fixture = makeFixture();
      const registry = new ProcessRegistry();
      registries.push(registry);
      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        QWEN_CLI_ENTRY: fixture.workerScript,
        FAKE_STANDBY_MODE: 'hang_bind',
      };
      const diagnostics: string[] = [];
      const pool = new StandbyChannelPool({
        processRegistry: registry,
        initialWarmupDelayMs: 5,
        claimTimeoutMs: 10_000,
        readyTimeoutMs: 10_000,
        replenishDelayMs: 10_000,
        onDiagnosticLine: (line) => diagnostics.push(line),
        createStandbyStderrSink: (pid) =>
          createStderrForwarder({
            prefix: `[claim-${pid}] `,
            onDiagnosticLine: (line) => diagnostics.push(line),
          }),
        resolveLaunchSpec: () => {
          const launch = prepareAcpChildLaunch({ sourceEnv: baseEnv });
          return {
            execPath: process.execPath,
            cliEntry: launch.cliEntry,
            nodeArgs: launch.nodeArgs,
            cliArgs: launch.cliArgs,
            childEnv: launch.childEnv,
            standbyCwd: fixture.standbyCwd,
          };
        },
      });
      pools.push(pool);
      pool.scheduleInitialWarmup();
      await waitForCondition(() => pool.snapshot().state === 'ready');
      const standbyPid = pool.snapshot().pid!;
      const launch = prepareAcpChildLaunch({ sourceEnv: baseEnv });
      const fingerprint = computeStandbyFingerprint({
        execPath: process.execPath,
        cliEntry: launch.cliEntry,
        nodeArgs: launch.nodeArgs,
        cliArgs: launch.cliArgs,
        childEnv: launch.childEnv,
      });

      // Waiting for this stderr proves the child has read the bind frame but
      // deliberately not answered it, so the slot is actually claiming.
      const claim = pool.tryClaim({
        fingerprint,
        workspaceCwd: fixture.workspaceA,
        capabilities: {},
      });
      await waitForCondition(() =>
        diagnostics.some((line) => line.includes('bind-waiting')),
      );
      if (method === 'shutdown') {
        await pool.shutdown();
      } else {
        pool.killAllSync();
      }
      await expect(claim).resolves.toBeUndefined();
      await waitForCondition(() => !isPidAlive(standbyPid));
      await waitForCondition(() => registry.committedProcessCount === 0);
      await expect(registry.shutdown()).resolves.toBeUndefined();
    },
  );

  it('reaps a child that never becomes ready and records its warmup failure', async () => {
    const fixture = makeFixture();
    const registry = new ProcessRegistry();
    registries.push(registry);
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      QWEN_CLI_ENTRY: fixture.workerScript,
      FAKE_STANDBY_MODE: 'hang_ready',
    };
    const pool = new StandbyChannelPool({
      processRegistry: registry,
      initialWarmupDelayMs: 5,
      readyTimeoutMs: 100,
      replenishDelayMs: 10_000,
      resolveLaunchSpec: () => {
        const launch = prepareAcpChildLaunch({ sourceEnv: baseEnv });
        return {
          execPath: process.execPath,
          cliEntry: launch.cliEntry,
          nodeArgs: launch.nodeArgs,
          cliArgs: launch.cliArgs,
          childEnv: launch.childEnv,
          standbyCwd: fixture.standbyCwd,
        };
      },
    });
    pools.push(pool);
    pool.scheduleInitialWarmup();
    await waitForCondition(() => pool.snapshot().pid !== undefined);
    const pid = pool.snapshot().pid!;
    await waitForCondition(() => pool.snapshot().warmupsFailed === 1);
    expect(pool.snapshot().consecutiveFailures).toBe(1);
    expect(pool.snapshot().circuitOpen).toBe(false);
    expect(pool.snapshot().state).toBe('idle');
    await waitForCondition(() => !isPidAlive(pid));
    await waitForCondition(() => registry.committedProcessCount === 0);
  });
});
