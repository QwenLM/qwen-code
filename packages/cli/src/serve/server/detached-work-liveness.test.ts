/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs, { type Dir } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BackgroundShellRegistry,
  type ShellTaskRegistration,
} from '@qwen-code/qwen-code-core/services/backgroundShellRegistry.js';
import * as processLiveness from '@qwen-code/qwen-code-core/utils/process-liveness.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resolveDetachedBackgroundWork,
  resetDetachedWorkProbeCache,
  type ProcessInspector,
} from './detached-work-liveness.js';

let tempRoot: string;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'detached-work-'));
  resetDetachedWorkProbeCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function writeShellSidecar(
  sessionId: string,
  shellId: string,
  payload: Record<string, unknown> | null,
): void {
  const dir = path.join(tempRoot, 'background-shells', sessionId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `shell-${shellId}.status`),
    JSON.stringify(payload, null, 2),
  );
}

const RUNNING = (pid: number | undefined, startTime = '2026-01-01T00:00:00Z') =>
  ({
    id: 'x',
    status: 'running',
    command: 'npm run dev',
    cwd: '/repo',
    startTime,
    updatedAt: startTime,
    ...(pid !== undefined ? { pid } : {}),
  }) as Record<string, unknown>;

const TERMINAL = {
  id: 'x',
  status: 'completed',
  command: 'npm run build',
  cwd: '/repo',
  startTime: '2026-01-01T00:00:00Z',
  endTime: '2026-01-01T00:01:00Z',
  exitCode: 0,
};

const verified: ProcessInspector = () => 'alive-verified';
const dead: ProcessInspector = () => 'dead';
const unverifiable: ProcessInspector = () => 'alive-unverified';

// opendir's traversal order is filesystem-dependent, so a test that depends
// on where an entry lands pins the order with this fake Dir.
function entriesInOrder(names: readonly string[]): Dir {
  return (async function* () {
    for (const name of names) {
      yield { name, isFile: () => true, isDirectory: () => false };
    }
  })() as unknown as Dir;
}

function resolve(sessionIds: string[], inspector: ProcessInspector) {
  return resolveDetachedBackgroundWork({
    sessionIds,
    projectTempDir: tempRoot,
    inspector,
  });
}

describe('resolveDetachedBackgroundWork', () => {
  it('reports running when a sidecar claims a verified-live pid', async () => {
    writeShellSidecar('s1', 'bg_a1', RUNNING(123));
    expect((await resolve(['s1'], verified)).get('s1')).toBe('running');
  });

  it('reports nothing when every running pid is provably dead', async () => {
    writeShellSidecar('s1', 'bg_a1', RUNNING(123));
    writeShellSidecar('s1', 'bg_a2', RUNNING(124));
    expect((await resolve(['s1'], dead)).get('s1')).toBeUndefined();
  });

  it('reports unknown when a running pid cannot be verified', async () => {
    writeShellSidecar('s1', 'bg_a1', RUNNING(123));
    expect((await resolve(['s1'], unverifiable)).get('s1')).toBe('unknown');
  });

  it('settles a registry-written sidecar against the live writer process', async (ctx) => {
    // Real writer (core registry) + real reader (default inspector): the
    // production write path must carry the identity tokens the probe needs,
    // or a verified-running verdict is unreachable outside of tests.
    const selfProcStart = processLiveness.readProcStartToken(process.pid);
    const selfPidNs = processLiveness.readPidNamespaceId();
    if (selfProcStart === null || selfPidNs === null) {
      ctx.skip(); // identity tokens are Linux-procfs only; token-less paths covered above
      return;
    }
    const sessionDir = path.join(tempRoot, 'background-shells', 'live');
    fs.mkdirSync(sessionDir, { recursive: true });
    const registration: ShellTaskRegistration = {
      shellId: 'bg_live1',
      command: 'sleep 60',
      cwd: tempRoot,
      pid: process.pid,
      status: 'running',
      startTime: Date.now(),
      outputPath: path.join(sessionDir, 'shell-bg_live1.output'),
      abortController: new AbortController(),
    };
    new BackgroundShellRegistry().register(registration);

    const payload = JSON.parse(
      fs.readFileSync(path.join(sessionDir, 'shell-bg_live1.status'), 'utf8'),
    ) as Record<string, unknown>;
    expect(payload['pid']).toBe(process.pid);
    expect(payload['procStart']).toBe(selfProcStart);
    expect(payload['pidNs']).toBe(selfPidNs);

    const verdicts = await resolveDetachedBackgroundWork({
      sessionIds: ['live'],
      projectTempDir: tempRoot,
    });
    expect(verdicts.get('live')).toBe('running');
  });

  it('reports nothing for terminal-only sidecars', async () => {
    writeShellSidecar('s1', 'bg_a1', TERMINAL);
    expect((await resolve(['s1'], verified)).get('s1')).toBeUndefined();
  });

  it('reports unknown for a running sidecar without a pid', async () => {
    writeShellSidecar('s1', 'bg_a1', RUNNING(undefined));
    expect((await resolve(['s1'], verified)).get('s1')).toBe('unknown');
  });

  it('reports nothing for a session with no shell directory', async () => {
    expect((await resolve(['s1'], verified)).get('s1')).toBeUndefined();
  });

  it('prefers running over unknown when one shell verifies', async () => {
    writeShellSidecar('s1', 'bg_a1', RUNNING(123));
    writeShellSidecar('s1', 'bg_a2', RUNNING(undefined));
    expect((await resolve(['s1'], verified)).get('s1')).toBe('running');
  });

  it('treats an unreadable sidecar as unknown, not terminal', async () => {
    const dir = path.join(tempRoot, 'background-shells', 's1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'shell-bg_bad.status'), '{oops');
    expect((await resolve(['s1'], dead)).get('s1')).toBe('unknown');
  });

  it('treats a valid JSON null sidecar as unknown', async () => {
    writeShellSidecar('s1', 'bad', null);
    expect((await resolve(['s1'], dead)).get('s1')).toBe('unknown');
  });

  it('reports unknown when the shell directory cannot be read', async () => {
    writeShellSidecar('s1', 'bg_a1', RUNNING(123));
    vi.spyOn(fsp, 'opendir').mockRejectedValueOnce(
      Object.assign(new Error('denied'), { code: 'EACCES' }),
    );
    expect((await resolve(['s1'], dead)).get('s1')).toBe('unknown');
  });

  it('reads a command above 16 KiB within the registry sidecar limit', async () => {
    writeShellSidecar('s1', 'bg_a1', {
      ...RUNNING(123),
      command: 'x'.repeat(20_000),
    });
    expect((await resolve(['s1'], verified)).get('s1')).toBe('running');
  });

  it('reports unknown for an oversized status file', async () => {
    writeShellSidecar('s1', 'bg_a1', {
      ...RUNNING(123),
      command: 'x'.repeat(65 * 1024),
    });
    const inspector = vi.fn(verified);
    expect((await resolve(['s1'], inspector)).get('s1')).toBe('unknown');
    expect(inspector).not.toHaveBeenCalled();
  });

  it('settles a missing-identity pid as dead when no process owns it', async () => {
    // Namespace-less platform: ESRCH alone is definitive there. On hosts
    // with pid namespaces the same record stays unknown (covered below).
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.spyOn(processLiveness, 'readPidNamespaceId').mockReturnValue(null);
    writeShellSidecar('s1', 'bg_a1', RUNNING(123));
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });
    expect(
      (
        await resolveDetachedBackgroundWork({
          sessionIds: ['s1'],
          projectTempDir: tempRoot,
        })
      ).get('s1'),
    ).toBeUndefined();
  });

  it('stays unknown when a missing-identity pid exists but cannot be verified', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.spyOn(processLiveness, 'readPidNamespaceId').mockReturnValue(null);
    writeShellSidecar('s1', 'bg_a1', RUNNING(123));
    vi.spyOn(process, 'kill').mockReturnValue(true);
    expect(
      (
        await resolveDetachedBackgroundWork({
          sessionIds: ['s1'],
          projectTempDir: tempRoot,
        })
      ).get('s1'),
    ).toBe('unknown');
  });

  it('stays unknown when a start token is recorded without a namespace claim', async () => {
    // A namespace-capable host shares its boot id across containers, so a
    // token without a namespace cannot rule out a sibling container's live
    // shell vanishing from the local table (#17819).
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.spyOn(processLiveness, 'readPidNamespaceId').mockReturnValue(123);
    writeShellSidecar('s1', 'bg_a1', {
      ...RUNNING(123),
      procStart: 'boot-x:4210',
    });
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });
    expect(
      (
        await resolveDetachedBackgroundWork({
          sessionIds: ['s1'],
          projectTempDir: tempRoot,
        })
      ).get('s1'),
    ).toBe('unknown');
  });

  it('stays unknown when Linux cannot read its own namespace', async () => {
    // A failed /proc/self/ns/pid read on Linux is not "no namespaces":
    // sibling containers sharing the runtime directory still make the local
    // pid table meaningless, so ESRCH there must not settle the verdict.
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.spyOn(processLiveness, 'readPidNamespaceId').mockReturnValue(null);
    writeShellSidecar('s1', 'bg_a1', RUNNING(123));
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });
    expect(
      (
        await resolveDetachedBackgroundWork({
          sessionIds: ['s1'],
          projectTempDir: tempRoot,
        })
      ).get('s1'),
    ).toBe('unknown');
  });

  it('stays unknown when the record claims a namespace this host is not in', async () => {
    // Shared runtime directory: the pid may be alive in a sibling container,
    // so the local table — where it resolves to nothing — cannot settle it.
    vi.spyOn(processLiveness, 'readPidNamespaceId').mockReturnValue(123);
    writeShellSidecar('s1', 'bg_a1', {
      ...RUNNING(123),
      pidNs: 456,
    });
    expect(
      (
        await resolveDetachedBackgroundWork({
          sessionIds: ['s1'],
          projectTempDir: tempRoot,
        })
      ).get('s1'),
    ).toBe('unknown');
  });

  it('stays unknown for a namespace claim without its paired start token', async () => {
    // The registry writes pidNs only alongside procStart, so a tokenless
    // namespace record comes from a foreign writer or an older schema; it
    // cannot anchor the shell to this host, and the sidecar may have been
    // written by a machine sharing this runtime directory — a local ESRCH
    // settles nothing (#17819).
    vi.spyOn(processLiveness, 'readPidNamespaceId').mockReturnValue(123);
    writeShellSidecar('s1', 'bg_a1', {
      ...RUNNING(123),
      pidNs: 123,
    });
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });
    expect(
      (
        await resolveDetachedBackgroundWork({
          sessionIds: ['s1'],
          projectTempDir: tempRoot,
        })
      ).get('s1'),
    ).toBe('unknown');
  });

  it('uses the recorded OS identity even when the background registration time differs', async () => {
    const procStart = 'abc:1234';
    const pidNs = 123;
    vi.spyOn(processLiveness, 'readLocalBootId').mockReturnValue('abc');
    vi.spyOn(processLiveness, 'readPidNamespaceId').mockReturnValue(pidNs);
    vi.spyOn(processLiveness, 'readProcStartToken')
      .mockReturnValueOnce(procStart)
      .mockReturnValueOnce('abc:5678')
      .mockReturnValueOnce(procStart);
    vi.spyOn(processLiveness, 'isZombie').mockReturnValue(false);
    vi.spyOn(process, 'kill').mockReturnValue(true);
    const base = RUNNING(123, '2000-01-01T00:00:00Z');
    writeShellSidecar('promoted', 'bg_a1', {
      ...base,
      procStart,
      pidNs,
      status: 'cancelled',
    });
    writeShellSidecar('reused', 'bg_a1', { ...base, procStart, pidNs });
    writeShellSidecar('transport-failed', 'bg_a1', {
      ...base,
      procStart,
      pidNs,
      status: 'failed',
    });
    writeShellSidecar('legacy', 'bg_a1', base);
    writeShellSidecar('malformed', 'bg_a1', {
      ...base,
      procStart: 'abc:bad',
      pidNs,
    });
    const verdicts = await resolveDetachedBackgroundWork({
      sessionIds: [
        'promoted',
        'reused',
        'transport-failed',
        'legacy',
        'malformed',
      ],
      projectTempDir: tempRoot,
    });
    expect(verdicts.get('promoted')).toBe('running');
    expect(verdicts.get('reused')).toBeUndefined();
    expect(verdicts.get('transport-failed')).toBe('running');
    expect(verdicts.get('legacy')).toBe('unknown');
    expect(verdicts.get('malformed')).toBe('unknown');
  });

  it('ignores non-status files in the shell directory', async () => {
    const dir = path.join(tempRoot, 'background-shells', 's1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'shell-bg_a1.output'), 'hello');
    expect((await resolve(['s1'], verified)).get('s1')).toBeUndefined();
  });

  it('caps probed status files, not directory entries', async () => {
    // Dead verdicts force a full scan past every sidecar, so the probe cap
    // is observable: noise files and completed records must not consume the
    // budget, and only the 129th sidecar that reaches the process probe
    // pushes the verdict to `unknown` (#17819).
    const noisy = path.join(tempRoot, 'background-shells', 'noisy');
    fs.mkdirSync(noisy, { recursive: true });
    for (let i = 0; i < 40; i += 1) {
      fs.writeFileSync(path.join(noisy, `noise-${i}.output`), '');
    }
    for (let i = 0; i < 128; i += 1) {
      writeShellSidecar(
        'noisy',
        `bg_${String(i).padStart(3, '0')}`,
        RUNNING(123),
      );
    }
    expect((await resolve(['noisy'], dead)).get('noisy')).toBeUndefined();

    // Probe budget without progress: an unverifiable claim stays on disk,
    // so the 129th probe-eligible record caps the pass and the verdict is
    // `unknown`.
    const crowded = path.join(tempRoot, 'background-shells', 'crowded');
    fs.mkdirSync(crowded, { recursive: true });
    for (let i = 0; i < 129; i += 1) {
      writeShellSidecar(
        'crowded',
        `bg_${String(i).padStart(3, '0')}`,
        RUNNING(123),
      );
    }
    expect((await resolve(['crowded'], unverifiable)).get('crowded')).toBe(
      'unknown',
    );
    resetDetachedWorkProbeCache();

    // The same shape with provably-dead pids still caps: the scan is
    // single-pass and read-only, so the 129th probe-eligible record
    // exhausts the budget and the verdict degrades to the conservative
    // `unknown` — the disproven records stay on disk for a later scan.
    expect((await resolve(['crowded'], dead)).get('crowded')).toBe('unknown');
    resetDetachedWorkProbeCache();
  });

  it('keeps every sidecar on disk (read-only scan)', async () => {
    writeShellSidecar('s1', 'bg_a1', RUNNING(123));
    writeShellSidecar('s1', 'bg_a2', TERMINAL);
    const dir = path.join(tempRoot, 'background-shells', 's1');
    expect((await resolve(['s1'], dead)).get('s1')).toBeUndefined();
    // The scan is read-only: a disproven running claim and a shell-reported
    // terminal record both stay on disk. The shell tool's guidance directs
    // the model to read these files for terminal status and exit codes, and
    // untrusted-runtime list/search requests must not write at all.
    expect(fs.readdirSync(dir).sort()).toEqual([
      'shell-bg_a1.status',
      'shell-bg_a2.status',
    ]);

    writeShellSidecar('s2', 'bg_a1', RUNNING(123));
    expect((await resolve(['s2'], unverifiable)).get('s2')).toBe('unknown');
    // An unverifiable claim cannot be settled — deleting it would discard
    // the only signal that a shell might still be running.
    expect(
      fs.readdirSync(path.join(tempRoot, 'background-shells', 's2')),
    ).toHaveLength(1);
  });

  it('does not let accumulated completed sidecars exhaust the probe budget', async () => {
    // Terminal records never reach the process probe, so a session that
    // has run hundreds of shells cannot push its live claims past the
    // probe budget (R1-2). Settled history is still charged against the
    // read cap — 201 reads stay within 256 — and is never deleted.
    const settled = path.join(tempRoot, 'background-shells', 'settled');
    fs.mkdirSync(settled, { recursive: true });
    for (let i = 0; i < 200; i += 1) {
      writeShellSidecar(
        'settled',
        `bg_${String(i).padStart(3, '0')}`,
        TERMINAL,
      );
    }
    writeShellSidecar('settled', 'bg_live', RUNNING(123));
    expect((await resolve(['settled'], verified)).get('settled')).toBe(
      'running',
    );
    // Read-only scan: the settled history and the registry-owned live
    // claim all survive, and a cold scan re-verifies the live claim.
    expect(fs.readdirSync(settled)).toHaveLength(201);
    resetDetachedWorkProbeCache();
    expect((await resolve(['settled'], verified)).get('settled')).toBe(
      'running',
    );
  });

  it('keeps a live shell discoverable under settled history', async () => {
    // The probe budget counts only records that reach the process probe, so
    // settled history within the read cap can never hide a running shell
    // behind a spurious `unknown` (R1-2); no deletion pass is needed to
    // make that true.
    const buried = path.join(tempRoot, 'background-shells', 'buried');
    fs.mkdirSync(buried, { recursive: true });
    for (let i = 0; i < 250; i += 1) {
      writeShellSidecar('buried', `bg_${String(i).padStart(3, '0')}`, TERMINAL);
    }
    writeShellSidecar('buried', 'bg_live', RUNNING(123));
    expect((await resolve(['buried'], verified)).get('buried')).toBe('running');
    resetDetachedWorkProbeCache();

    // Unrecognized records still cap the verdict at `unknown`, and since
    // they never reach the process probe they consume none of its budget:
    // 128 unrecognized records plus a live shell still resolve to
    // `running`.
    const capped = path.join(tempRoot, 'background-shells', 'capped');
    fs.mkdirSync(capped, { recursive: true });
    for (let i = 0; i < 128; i += 1) {
      writeShellSidecar('capped', `bg_${String(i).padStart(3, '0')}`, {
        ...TERMINAL,
        status: 'unexpected',
      });
    }
    writeShellSidecar('capped', 'bg_live', RUNNING(123));
    expect((await resolve(['capped'], verified)).get('capped')).toBe('running');
    resetDetachedWorkProbeCache();
  });

  it('caps status-file reads per session and keeps every file on disk', async () => {
    // A record must be read before it can be classified, so the read cap
    // is charged where the sidecar is opened — even for fully settled
    // history. Past 256 reads the scan stops reading (exactly 256 sidecars
    // are opened) and degrades to the advisory `unknown`; no file is ever
    // removed (#17819).
    const drained = path.join(tempRoot, 'background-shells', 'drained');
    fs.mkdirSync(drained, { recursive: true });
    for (let i = 0; i < 257; i += 1) {
      writeShellSidecar(
        'drained',
        `bg_${String(i).padStart(3, '0')}`,
        TERMINAL,
      );
    }
    const openSpy = vi.spyOn(fs.promises, 'open');
    try {
      expect((await resolve(['drained'], dead)).get('drained')).toBe('unknown');
      expect(
        openSpy.mock.calls.filter(([p]) => String(p).endsWith('.status')),
      ).toHaveLength(256);
      expect(fs.readdirSync(drained)).toHaveLength(257);
    } finally {
      openSpy.mockRestore();
    }
    resetDetachedWorkProbeCache();

    // A live claim positioned beyond the read cap degrades the whole
    // verdict to `unknown` without ever being probed — advisory only,
    // deletion stays possible, and every sidecar survives for a later
    // (trimmed-history) scan to classify. Directory order is not
    // guaranteed, so the traversal order is pinned with a mocked opendir:
    // with the live claim first it verifies to `running`; with it last the
    // read cap stops the scan before the probe.
    const buried = path.join(tempRoot, 'background-shells', 'buried-live');
    fs.mkdirSync(buried, { recursive: true });
    for (let i = 0; i < 260; i += 1) {
      writeShellSidecar(
        'buried-live',
        `bg_${String(i).padStart(3, '0')}`,
        TERMINAL,
      );
    }
    writeShellSidecar('buried-live', 'bg_live', RUNNING(123));
    const terminalNames = Array.from(
      { length: 260 },
      (_, i) => `shell-bg_${String(i).padStart(3, '0')}.status`,
    );

    const liveFirst = vi.fn(verified);
    vi.spyOn(fsp, 'opendir').mockResolvedValueOnce(
      entriesInOrder(['shell-bg_live.status', ...terminalNames]),
    );
    expect((await resolve(['buried-live'], liveFirst)).get('buried-live')).toBe(
      'running',
    );
    expect(liveFirst).toHaveBeenCalledTimes(1);
    resetDetachedWorkProbeCache();

    const liveLast = vi.fn(verified);
    vi.spyOn(fsp, 'opendir').mockResolvedValueOnce(
      entriesInOrder([...terminalNames, 'shell-bg_live.status']),
    );
    expect((await resolve(['buried-live'], liveLast)).get('buried-live')).toBe(
      'unknown',
    );
    expect(liveLast).not.toHaveBeenCalled();
    // Read-only scan: all 261 sidecars survive for a later scan.
    expect(fs.readdirSync(buried)).toHaveLength(261);
  });

  it('serves repeat probes from the TTL cache', async () => {
    writeShellSidecar('s1', 'bg_a1', RUNNING(123));
    let calls = 0;
    const counting: ProcessInspector = (...args) => {
      calls += 1;
      return verified(...args);
    };
    const first = await resolve(['s1'], counting);
    const second = await resolve(['s1'], counting);
    expect(first.get('s1')).toBe('running');
    expect(second.get('s1')).toBe('running');
    expect(calls).toBe(1);
  });

  it('rechecks a cached shell when the live session changes', async () => {
    const startedAt = Date.parse('2026-01-01T00:00:00Z');
    writeShellSidecar('s1', 'bg_a1', {
      ...RUNNING(123),
      startTime: new Date(startedAt).toISOString(),
    });
    const opts = {
      projectTempDir: tempRoot,
      sessionIds: ['s1'],
      inspector: verified,
    };
    const probe = (liveSince?: number) =>
      resolveDetachedBackgroundWork({
        ...opts,
        ...(liveSince === undefined
          ? {}
          : { liveSince: new Map([['s1', liveSince]]) }),
      });

    expect((await probe()).get('s1')).toBe('running');
    expect((await probe(startedAt - 1)).get('s1')).toBeUndefined();
    expect((await probe(startedAt + 1)).get('s1')).toBe('running');
  });

  it('negative results are cached too, until the TTL expires', async () => {
    // An unverifiable running claim keeps its sidecar on disk and its
    // `unknown` verdict cached; once the TTL expires the probe re-runs and
    // a claim that now verifies flips to `running`. A dead-disproven claim
    // also stays on disk, but identity-verified death can never flip back.
    writeShellSidecar('s1', 'bg_a1', RUNNING(123));
    let calls = 0;
    let verdict: ReturnType<ProcessInspector> = 'alive-unverified';
    const flipping: ProcessInspector = (...args) => {
      calls += 1;
      return verdict === 'alive-unverified'
        ? unverifiable(...args)
        : verified(...args);
    };
    const t0 = 1_000_000;
    await resolveDetachedBackgroundWork({
      sessionIds: ['s1'],
      projectTempDir: tempRoot,
      inspector: flipping,
      now: t0,
    });
    // Still within TTL: the unknown verdict sticks even though the shell
    // would now verify.
    const fresh = await resolveDetachedBackgroundWork({
      sessionIds: ['s1'],
      projectTempDir: tempRoot,
      inspector: flipping,
      now: t0 + 1000,
    });
    expect(fresh.get('s1')).toBe('unknown');
    expect(calls).toBe(1);
    verdict = 'alive-verified';
    const afterExpiry = await resolveDetachedBackgroundWork({
      sessionIds: ['s1'],
      projectTempDir: tempRoot,
      inspector: flipping,
      now: t0 + 60_000,
    });
    expect(afterExpiry.get('s1')).toBe('running');
    expect(calls).toBe(2);
  });

  it('caps probes per refresh and rolls the rest over', async () => {
    for (const s of ['s1', 's2', 's3']) {
      writeShellSidecar(s, 'bg_a1', RUNNING(123));
    }
    const probed: string[] = [];
    const counting: ProcessInspector = (pid) => {
      probed.push(String(pid));
      return 'alive-verified';
    };
    const opts = {
      sessionIds: ['s1', 's2', 's3'],
      projectTempDir: tempRoot,
      inspector: counting,
      now: 1_000_000,
      maxSessionsPerRefresh: 2,
    };
    const first = await resolveDetachedBackgroundWork(opts);
    expect(probed).toHaveLength(2);
    const second = await resolveDetachedBackgroundWork({
      ...opts,
      now: 1_000_001,
    });
    expect(probed).toHaveLength(3);
    expect(first.size).toBe(2);
    expect(second.size).toBe(3);
  });
});
