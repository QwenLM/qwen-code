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
        timeout: 150,
        env: process.env,
        killGraceMs: 100,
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
  },
);
