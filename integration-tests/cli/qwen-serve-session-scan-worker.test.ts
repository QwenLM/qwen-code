/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Real-daemon verification for the persistent Rust session-scan worker.
 *
 * Drives actual `qwen serve` processes over HTTP with isolated storage and
 * asserts on the real process tree: one worker reused across a concurrent
 * multi-workspace burst, one-shot fallback when that worker is killed, lazy
 * respawn after the crash backoff, and zero orphan workers when the daemon
 * exits gracefully or is hard-killed.
 *
 * A repeat listing of an already-scanned workspace is served from the daemon's
 * metadata/snapshot path without any native scan, so crash recovery is
 * witnessed against workspaces whose catalog is still cold.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveSessionScanner } from '@qwen-code/qwen-code-core/services/session-scanner.js';
import {
  countDescendants,
  spawnDaemon,
  sleep,
  type SpawnedDaemon,
} from './_daemon-harness.js';

const WORKER_FILTER = 'qwen-session-scan.*worker';
const SESSIONS_PER_WORKSPACE = 24;

interface Fixture {
  readonly root: string;
  readonly qwenHome: string;
  readonly warm: readonly string[];
  readonly coldDuring: string;
  readonly coldAfter: string;
  readonly coldBurst: readonly [string, string];
}

function projectSlug(cwd: string): string {
  return path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

function seedWorkspace(
  qwenHome: string,
  workspaceCwd: string,
  tag: string,
): { pinnedSessionId: string; count: number } {
  const chatsDir = path.join(
    qwenHome,
    'projects',
    projectSlug(workspaceCwd),
    'chats',
  );
  fs.mkdirSync(chatsDir, { recursive: true });
  for (let i = 0; i < SESSIONS_PER_WORKSPACE; i += 1) {
    const sessionId = `${tag}0000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
    const record = {
      uuid: `u-${tag}-${i}`,
      parentUuid: null,
      sessionId,
      cwd: workspaceCwd,
      version: '0.29.10',
      timestamp: `2026-12-12T0${i % 10}:10:00.000Z`,
      type: 'user',
      message: { role: 'user', parts: [{ text: `worker rig ${tag} ${i}` }] },
    };
    fs.writeFileSync(
      path.join(chatsDir, `${sessionId}.jsonl`),
      `${JSON.stringify(record)}\n`,
      'utf8',
    );
  }

  // Title sidecars are only consulted when the transcript carries no user
  // prompt, so the pinned row is deliberately prompt-less.
  const pinnedSessionId = `${tag}9999999-9999-4999-8999-999999999999`;
  fs.writeFileSync(
    path.join(chatsDir, `${pinnedSessionId}.jsonl`),
    `${JSON.stringify({
      uuid: `u-${tag}-pinned`,
      parentUuid: null,
      sessionId: pinnedSessionId,
      cwd: workspaceCwd,
      version: '0.29.10',
      timestamp: '2026-12-12T09:30:00.000Z',
      type: 'assistant',
      message: { role: 'model', parts: [{ text: 'assistant only' }] },
    })}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(chatsDir, `${pinnedSessionId}.title.json`),
    JSON.stringify({
      version: 1,
      displayName: `Pinned ${tag} title`,
      source: 'manual',
    }),
    'utf8',
  );
  return { pinnedSessionId, count: SESSIONS_PER_WORKSPACE + 1 };
}

function buildFixture(): Fixture {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-scan-worker-rig-')),
  );
  const qwenHome = path.join(root, '.qwen');
  const names = [
    'ws-warm-a',
    'ws-warm-b',
    'ws-cold-during',
    'ws-cold-after',
    'ws-cold-burst-a',
    'ws-cold-burst-b',
  ];
  const dirs = names.map((name) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  });
  const [warmA, warmB, coldDuring, coldAfter, coldBurstA, coldBurstB] =
    dirs as [string, string, string, string, string, string];
  seedWorkspace(qwenHome, warmA, 'a');
  seedWorkspace(qwenHome, warmB, 'b');
  seedWorkspace(qwenHome, coldDuring, 'e');
  seedWorkspace(qwenHome, coldAfter, 'f');
  seedWorkspace(qwenHome, coldBurstA, 'c');
  seedWorkspace(qwenHome, coldBurstB, 'd');
  return {
    root,
    qwenHome,
    warm: [warmA, warmB],
    coldDuring,
    coldAfter,
    coldBurst: [coldBurstA, coldBurstB],
  };
}

/**
 * CPU time burned by a live worker, in nanoseconds. procfs is Linux-only: macOS
 * is POSIX but has no `/proc`, and its `ps -o time=` resolves to whole seconds —
 * too coarse to witness a sub-second burst. The CPU witness therefore runs on
 * Linux only; worker reuse, row parity and the orphan checks below run on every
 * POSIX host.
 *
 * `schedstat`'s first field is nanoseconds on the CPU. The `stat` tick counters
 * are only whole scheduler ticks (10 ms), and a cold burst can finish inside one
 * tick — the tick counter legitimately reads 0 for a process that did real work,
 * which would make this witness flaky rather than wrong. Ticks remain the
 * fallback for kernels built without schedstat.
 */
const hasProcfs = process.platform === 'linux';
const TICK_NANOS = 10_000_000;

function workerCpuNanos(pid: number): number {
  try {
    const [onCpu] = fs
      .readFileSync(`/proc/${pid}/schedstat`, 'utf8')
      .trim()
      .split(' ');
    const nanos = Number(onCpu);
    if (Number.isFinite(nanos)) return nanos;
  } catch {
    // Kernel without schedstat: fall back to whole-tick accounting.
  }
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return (Number(fields[11]) + Number(fields[12])) * TICK_NANOS;
}

function workerPids(daemonPid: number): number[] {
  return countDescendants(daemonPid, { acpFilter: WORKER_FILTER }).acpChildren;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(50);
  }
  return predicate();
}

/**
 * A non-primary workspace can answer 200 with zero rows until its runtime
 * finishes bootstrapping. Retry while empty so the first *non-empty* listing is
 * still the cold native scan for a workspace nobody has listed before.
 */
async function listSessionsWhenReady(
  daemon: SpawnedDaemon,
  workspaceCwd: string,
  query = '',
): Promise<SessionRow[]> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const rows = await listSessions(daemon, workspaceCwd, query);
    if (rows.length > 0 || Date.now() > deadline) return rows;
    await sleep(100);
  }
}

interface SessionRow {
  sessionId: string;
  displayName: string | null;
  titleSource: string | null;
  createdAt: string | null;
}

async function listSessions(
  daemon: SpawnedDaemon,
  workspaceCwd: string,
  query = '',
): Promise<SessionRow[]> {
  const separator = query ? '&' : '?';
  const url =
    `${daemon.base}/workspaces/${encodeURIComponent(workspaceCwd)}/sessions` +
    `${query}${separator}size=100`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${daemon.token}` },
  });
  const body = await response.text();
  expect(response.status, `GET ${url} -> ${body}`).toBe(200);
  const payload = JSON.parse(body) as {
    sessions?: Array<Record<string, unknown>>;
  };
  return (payload.sessions ?? []).map((row) => ({
    sessionId: String(row['sessionId']),
    displayName:
      typeof row['displayName'] === 'string' ? row['displayName'] : null,
    titleSource:
      typeof row['titleSource'] === 'string' ? row['titleSource'] : null,
    createdAt: typeof row['createdAt'] === 'string' ? row['createdAt'] : null,
  }));
}

async function waitForSessions(
  daemon: SpawnedDaemon,
  workspaceCwd: string,
): Promise<SessionRow[]> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const url = `${daemon.base}/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?size=100`;
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${daemon.token}` },
    });
    if (response.status === 200) {
      const payload = (await response.json()) as {
        sessions?: Array<Record<string, unknown>>;
      };
      return (payload.sessions ?? []).map((row) => ({
        sessionId: String(row['sessionId']),
        displayName:
          typeof row['displayName'] === 'string' ? row['displayName'] : null,
        titleSource:
          typeof row['titleSource'] === 'string' ? row['titleSource'] : null,
        createdAt:
          typeof row['createdAt'] === 'string' ? row['createdAt'] : null,
      }));
    }
    if (Date.now() > deadline) {
      throw new Error(
        `sessions route never became ready: ${response.status}\n${daemon.stdoutBuf.value}`,
      );
    }
    await sleep(200);
  }
}

const HERMETIC_ENV_DROP = [/^QWEN_/, /^NODE_OPTIONS$/, /^OPENAI_/];
const sandboxed = Boolean(
  process.env['QWEN_SANDBOX'] &&
    process.env['QWEN_SANDBOX']!.toLowerCase() !== 'false',
);
const hasVendoredHelper =
  process.platform !== 'win32' && resolveSessionScanner() !== undefined;

describe.skipIf(
  process.platform === 'win32' || sandboxed || !hasVendoredHelper,
)('qwen serve persistent session-scan worker (real daemon)', () => {
  let fixture: Fixture | undefined;
  const daemons: SpawnedDaemon[] = [];

  const startDaemon = async (
    workspaces: readonly string[],
    extraEnv: Record<string, string> = {},
  ): Promise<SpawnedDaemon> => {
    const activeFixture = fixture!;
    const [first, ...rest] = workspaces as [string, ...string[]];
    const daemon = await spawnDaemon({
      workspaceCwd: first,
      bootTimeoutMs: 60_000,
      extraArgs: [
        '--no-web',
        ...rest.flatMap((workspace) => ['--workspace', workspace]),
      ],
      envDrop: HERMETIC_ENV_DROP,
      env: {
        HOME: activeFixture.root,
        QWEN_HOME: activeFixture.qwenHome,
        QWEN_RUNTIME_DIR: activeFixture.qwenHome,
        // Force the native dual-track regardless of corpus size so the
        // comparison is worker vs one-shot, not Rust vs JavaScript.
        QWEN_SESSION_SCAN_MIN_FILES: '0',
        ...extraEnv,
      },
    });
    daemons.push(daemon);
    await waitForSessions(daemon, first);
    return daemon;
  };

  beforeAll(() => {
    fixture = buildFixture();
  });

  afterAll(async () => {
    for (const daemon of daemons) {
      await daemon.dispose();
    }
    if (fixture) {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('reuses one worker across a concurrent burst and matches a worker-disabled daemon', async () => {
    const activeFixture = fixture!;
    const [warmA, warmB] = activeFixture.warm as [string, string];
    const workerDaemon = await startDaemon([
      ...activeFixture.warm,
      ...activeFixture.coldBurst,
      activeFixture.coldDuring,
      activeFixture.coldAfter,
    ]);

    const baselineA = await listSessions(workerDaemon, warmA);
    const baselineB = await listSessions(workerDaemon, warmB);
    expect(baselineA).toHaveLength(SESSIONS_PER_WORKSPACE + 1);
    expect(baselineB).toHaveLength(SESSIONS_PER_WORKSPACE + 1);
    const pinned = baselineA.find((row) => row.titleSource === 'manual');
    expect(pinned?.displayName).toBe('Pinned a title');

    const initialWorkers = workerPids(workerDaemon.daemon.pid!);
    expect(initialWorkers).toHaveLength(1);
    const reusedPid = initialWorkers[0]!;

    // Burst against workspaces that have never been listed: a repeat listing of
    // a warm workspace is served from the persisted session-list snapshot and
    // performs no native scan at all, so it cannot witness worker concurrency.
    const [burstA, burstB] = activeFixture.coldBurst;
    const cpuBefore = hasProcfs ? workerCpuNanos(reusedPid) : 0;
    const burstRows = await Promise.all([
      listSessionsWhenReady(workerDaemon, burstA),
      listSessionsWhenReady(workerDaemon, burstB),
      listSessionsWhenReady(workerDaemon, burstA, '?sortBy=lastUserPromptAt'),
      listSessionsWhenReady(workerDaemon, burstB, '?sortBy=lastUserPromptAt'),
      listSessionsWhenReady(workerDaemon, burstA),
      listSessionsWhenReady(workerDaemon, burstB),
      listSessionsWhenReady(workerDaemon, burstA, '?sortBy=lastUserPromptAt'),
      listSessionsWhenReady(workerDaemon, burstB, '?sortBy=lastUserPromptAt'),
    ]);
    for (const rows of burstRows) {
      expect(rows).toHaveLength(SESSIONS_PER_WORKSPACE + 1);
    }
    expect(workerPids(workerDaemon.daemon.pid!)).toEqual([reusedPid]);
    // The reused worker must actually have done the scanning: a regression that
    // serialised or bypassed worker-mode concurrency would leave CPU flat.
    if (hasProcfs) {
      expect(workerCpuNanos(reusedPid)).toBeGreaterThan(cpuBefore);
    }

    const controlDaemon = await startDaemon(activeFixture.warm, {
      QWEN_DISABLE_RUST_SESSION_SCAN_WORKER: '1',
    });
    expect(await listSessions(controlDaemon, warmA)).toEqual(baselineA);
    expect(await listSessions(controlDaemon, warmB)).toEqual(baselineB);
    expect(workerPids(controlDaemon.daemon.pid!)).toHaveLength(0);
    await controlDaemon.dispose();

    // Kill the live worker: a cold workspace must still be served, via the
    // existing one-shot path, while the crash backoff window is armed.
    process.kill(reusedPid, 'SIGKILL');
    expect(await waitFor(() => !isAlive(reusedPid), 10_000)).toBe(true);
    const duringBackoff = await listSessions(
      workerDaemon,
      activeFixture.coldDuring,
    );
    expect(duringBackoff).toHaveLength(SESSIONS_PER_WORKSPACE + 1);
    expect(duringBackoff.some((row) => row.titleSource === 'manual')).toBe(
      true,
    );

    // After the first crash backoff elapses, another cold workspace forces a
    // fresh native scan and the worker lazily respawns with a new pid.
    await sleep(2_000);
    const afterBackoff = await listSessions(
      workerDaemon,
      activeFixture.coldAfter,
    );
    expect(afterBackoff).toHaveLength(SESSIONS_PER_WORKSPACE + 1);
    const respawned = workerPids(workerDaemon.daemon.pid!);
    expect(respawned).toHaveLength(1);
    expect(respawned[0]).not.toBe(reusedPid);

    // Graceful daemon shutdown must not leave the worker behind.
    const orphanCandidate = respawned[0]!;
    await workerDaemon.dispose();
    expect(await waitFor(() => !isAlive(orphanCandidate), 10_000)).toBe(true);
  });

  it('leaves no orphan worker when the daemon is hard-killed', async () => {
    const activeFixture = fixture!;
    const [warmA] = activeFixture.warm as [string, string];
    const daemon = await startDaemon([warmA]);
    await listSessions(daemon, warmA);
    const workers = workerPids(daemon.daemon.pid!);
    expect(workers).toHaveLength(1);
    const workerPid = workers[0]!;

    // SIGKILL skips every JS exit hook, so only the worker's own stdin-EOF /
    // broken-pipe handling can reap it.
    process.kill(daemon.daemon.pid!, 'SIGKILL');
    expect(await waitFor(() => !isAlive(workerPid), 15_000)).toBe(true);
    await daemon.dispose();
  });
});
