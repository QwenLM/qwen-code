/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  execTrackedGhSubprocess,
  fetchGitHubPullRequests,
  terminateAndReapActiveGhSubprocesses,
} from './github-prs.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitForFile(
  filePath: string,
  timeoutMs = 5_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = (await readFile(filePath, 'utf8')).trim();
      if (content.length > 0) return content;
    } catch {
      // Not written yet.
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for marker file ${filePath}`);
}

function assertPidReaped(pid: number): void {
  // On POSIX, a zombie (<defunct>) still appears in `ps` with state Z and
  // still exists under /proc/<pid>. Verify neither a live nor defunct child
  // remains for this PID.
  let out = '';
  try {
    out = execFileSync('ps', ['-o', 'pid=,stat=', '-p', String(pid)], {
      encoding: 'utf8',
    }).trim();
  } catch {
    out = '';
  }
  expect(out).toBe('');
}

afterEach(async () => {
  await terminateAndReapActiveGhSubprocesses({ graceMs: 100 });
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform === 'win32')(
  'github-prs subprocess tracking and reaping',
  () => {
    it('escalates SIGTERM-ignoring subprocesses to SIGKILL on timeout and reaps them', async () => {
      const dir = await makeTempDir('qwen-gh-reap-timeout-');
      const marker = path.join(dir, 'pid');
      const script = path.join(dir, 'stub-gh');
      await writeFile(
        script,
        `#!/bin/sh
trap '' TERM
echo $$ > ${JSON.stringify(marker)}
sleep 30
`,
      );
      await chmod(script, 0o755);

      const pending = execTrackedGhSubprocess(script, [], {
        cwd: dir,
        // Keep the Node timeout above worst-case spawn-to-marker latency
        // (~355–370 ms measured on macOS) so SIGTERM never kills the shell
        // before it installs `trap '' TERM` and writes the marker.
        timeout: 1_000,
        env: process.env,
        killGraceMs: 150,
      });
      const pid = Number(await waitForFile(marker));
      const result = await pending;

      expect(result.aborted).toBe(false);
      expect(result.error).not.toBeNull();
      expect(result.error?.killed).toBe(true);
      assertPidReaped(pid);
    });

    it('kills and reaps a SIGTERM-ignoring gh child before settling on AbortSignal', async () => {
      const dir = await makeTempDir('qwen-gh-reap-abort-');
      const repoDir = path.join(dir, 'repo');
      const binDir = path.join(dir, 'bin');
      const marker = path.join(dir, 'pid');
      await mkdir(path.join(repoDir, '.git'), { recursive: true });
      await mkdir(binDir, { recursive: true });
      const fakeGh = path.join(binDir, 'gh');
      await writeFile(
        fakeGh,
        `#!/bin/sh
trap '' TERM
echo $$ > ${JSON.stringify(marker)}
sleep 30
`,
      );
      await chmod(fakeGh, 0o755);

      const controller = new AbortController();
      const pending = fetchGitHubPullRequests(
        repoDir,
        { ...process.env, PATH: `${binDir}:${process.env['PATH'] ?? ''}` },
        { signal: controller.signal },
      );
      const pid = Number(await waitForFile(marker));
      controller.abort();
      const result = await pending;

      expect(result.kind).toBe('failed');
      assertPidReaped(pid);
    });

    it('never spawns gh when given a pre-aborted AbortSignal', async () => {
      const dir = await makeTempDir('qwen-gh-preaborted-');
      const repoDir = path.join(dir, 'repo');
      const binDir = path.join(dir, 'bin');
      const marker = path.join(dir, 'spawned');
      await mkdir(path.join(repoDir, '.git'), { recursive: true });
      await mkdir(binDir, { recursive: true });
      const fakeGh = path.join(binDir, 'gh');
      await writeFile(
        fakeGh,
        `#!/bin/sh
echo spawned > ${JSON.stringify(marker)}
printf '[]\\n'
`,
      );
      await chmod(fakeGh, 0o755);

      const controller = new AbortController();
      controller.abort();
      const result = await fetchGitHubPullRequests(
        repoDir,
        { ...process.env, PATH: `${binDir}:${process.env['PATH'] ?? ''}` },
        { signal: controller.signal },
      );

      expect(result.kind).toBe('failed');
      await expect(readFile(marker, 'utf8')).rejects.toThrow();
    });

    it('terminateAndReapActiveGhSubprocesses kills and reaps untracked-signal gh children', async () => {
      const dir = await makeTempDir('qwen-gh-reap-shutdown-');
      const repoDir = path.join(dir, 'repo');
      const binDir = path.join(dir, 'bin');
      const marker = path.join(dir, 'pid');
      await mkdir(path.join(repoDir, '.git'), { recursive: true });
      await mkdir(binDir, { recursive: true });
      const fakeGh = path.join(binDir, 'gh');
      await writeFile(
        fakeGh,
        `#!/bin/sh
trap '' TERM
echo $$ > ${JSON.stringify(marker)}
sleep 30
`,
      );
      await chmod(fakeGh, 0o755);

      const pending = fetchGitHubPullRequests(repoDir, {
        ...process.env,
        PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
      });
      const pid = Number(await waitForFile(marker));
      await terminateAndReapActiveGhSubprocesses({ graceMs: 100 });

      assertPidReaped(pid);
      const result = await pending;
      expect(result.kind).toBe('failed');
    });

    it('surfaces ABORT_ERR rather than timeout when AbortSignal fires concurrently with timeout', async () => {
      const dir = await makeTempDir('qwen-gh-reap-race-');
      const marker = path.join(dir, 'pid');
      const script = path.join(dir, 'stub-gh');
      await writeFile(
        script,
        `#!/bin/sh
trap '' TERM
echo $$ > ${JSON.stringify(marker)}
sleep 30
`,
      );
      await chmod(script, 0o755);

      const controller = new AbortController();
      const pending = execTrackedGhSubprocess(script, [], {
        cwd: dir,
        // Keep the Node timeout above worst-case spawn-to-marker latency
        // (~355–370 ms measured on macOS) so the marker is written before
        // SIGTERM arrives; wait 1.5 s after the marker so the abort lands
        // after the 1.0 s SIGTERM and before the 2.5 s SIGKILL escalation.
        timeout: 1_000,
        env: process.env,
        signal: controller.signal,
        killGraceMs: 1_500,
      });
      const pid = Number(await waitForFile(marker));
      await new Promise((r) => setTimeout(r, 1_500));
      controller.abort();
      const result = await pending;

      expect(result.aborted).toBe(true);
      expect(result.error?.code).toBe('ABORT_ERR');
      assertPidReaped(pid);
    });

    it('clamps timeout + killGraceMs to 32-bit setTimeout max and catches synchronous execFile RangeError even with AbortSignal', async () => {
      const dir = await makeTempDir('qwen-gh-reap-clamp-');
      const script = path.join(dir, 'fast-gh');
      await writeFile(
        script,
        `#!/bin/sh
sleep 0.05
printf 'ok\\n'
`,
      );
      await chmod(script, 0o755);

      // Without clamping, 2_147_483_647 + 1_000 overflows Node's signed 32-bit
      // timer delay to 1ms and SIGKILLs the fast child before it finishes.
      const clamped = await execTrackedGhSubprocess(script, [], {
        cwd: dir,
        timeout: 2_147_483_647,
        killGraceMs: 1_000,
        env: process.env,
      });
      expect(clamped.aborted).toBe(false);
      expect(clamped.error).toBeNull();
      expect(clamped.stdout.trim()).toBe('ok');

      // Non-finite killGraceMs falls back to GH_KILL_GRACE_MS instead of
      // producing NaN (which Node's setTimeout coerces to a 1ms kill), and
      // omitting cwd works without invoking process.cwd().
      const nanGrace = await execTrackedGhSubprocess(script, [], {
        timeout: 5_000,
        killGraceMs: Number.NaN,
        env: process.env,
      });
      expect(nanGrace.aborted).toBe(false);
      expect(nanGrace.error).toBeNull();
      expect(nanGrace.stdout.trim()).toBe('ok');

      // Synchronous execFile validation errors resolve cleanly as result.error
      // even when an AbortSignal is attached (no TDZ ReferenceError on onAbort).
      const controller = new AbortController();
      const invalid = await execTrackedGhSubprocess(script, [], {
        cwd: dir,
        timeout: Number.POSITIVE_INFINITY,
        signal: controller.signal,
        env: process.env,
      });
      expect(invalid.aborted).toBe(false);
      expect(invalid.error?.code).toBe('ERR_OUT_OF_RANGE');
    });
  },
);
