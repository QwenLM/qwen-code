/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { freezeRender, probes, runCaptureTui } from './capture-tui.js';

async function withStdio(
  fn: () => Promise<void>,
): Promise<{ stdout: string; stderr: string }> {
  const sinks = { stdout: '', stderr: '' };
  const capture = (stream: 'stdout' | 'stderr') =>
    vi.spyOn(process[stream], 'write').mockImplementation(((
      chunk: string | Uint8Array,
    ) => {
      sinks[stream] +=
        typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
      return true;
    }) as never);
  const outSpy = capture('stdout');
  const errSpy = capture('stderr');
  try {
    await fn();
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
  return sinks;
}

function writeFakeTmux(dir: string): void {
  const binDir = join(dir, 'fakebin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    join(binDir, 'tmux'),
    `#!/bin/sh
[ "$1" = "-V" ] && { echo "tmux 3.9"; exit 0; }
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    s=$(printf '%s\\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1)
    [ -n "$s" ] && : > "$s"
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then exit 0; fi
done
printf 'MARK\\n'
exit 0
`,
    { mode: 0o755 },
  );
}

// A 0755 regular file with `#!/` passes resolveOnPath's X_OK + isFile check
// and then fails execve with EACCES across POSIX hosts regardless of uid,
// because `/` is a directory and cannot be executed as an interpreter.
const NON_ENOENT_SPAWN_FAIL_SHIM = '#!/\n';

describe('capture-tui probeOutput hung-with-code branches and wordings', () => {
  const realTmux = probes.tmux;
  const realFreeze = probes.freeze;
  const realFreezeBin = freezeRender.bin;

  beforeEach(() => {
    process.exitCode = undefined;
  });

  afterEach(() => {
    probes.tmux = realTmux;
    probes.freeze = realFreeze;
    freezeRender.bin = realFreezeBin;
    process.exitCode = undefined;
  });

  it.skipIf(process.platform === 'win32')(
    'classifies non-ENOENT spawn failure as hung with spawned: false, while ENOENT broken shebang falls through to absent',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-probe-eacces-'));
      const binDir = join(dir, 'bin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, 'tmux'), NON_ENOENT_SPAWN_FAIL_SHIM, {
        mode: 0o755,
      });
      writeFileSync(join(binDir, 'freeze'), NON_ENOENT_SPAWN_FAIL_SHIM, {
        mode: 0o755,
      });
      const realPath = process.env['PATH'];
      process.env['PATH'] = binDir;
      try {
        expect(probes.tmux()).toEqual({
          status: 'hung',
          code: 'EACCES',
          spawned: false,
        });
        expect(probes.freeze()).toEqual({
          status: 'hung',
          code: 'EACCES',
          spawned: false,
        });

        writeFileSync(join(binDir, 'tmux'), '#!/nonexistent-probe-interp\n', {
          mode: 0o755,
        });
        expect(probes.tmux()).toEqual({ status: 'absent' });
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'classifies non-zero exit, signal death, and ENOBUFS as hung with spawned: true',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-probe-ranfail-'));
      const binDir = join(dir, 'bin');
      mkdirSync(binDir, { recursive: true });
      const realPath = process.env['PATH'];
      process.env['PATH'] = binDir;
      try {
        writeFileSync(join(binDir, 'tmux'), '#!/bin/sh\nexit 2\n', {
          mode: 0o755,
        });
        writeFileSync(join(binDir, 'freeze'), '#!/bin/sh\nexit 5\n', {
          mode: 0o755,
        });
        expect(probes.tmux()).toEqual({
          status: 'hung',
          code: 'exit 2',
          spawned: true,
        });
        expect(probes.freeze()).toEqual({
          status: 'hung',
          code: 'exit 5',
          spawned: true,
        });

        writeFileSync(join(binDir, 'tmux'), '#!/bin/sh\nkill -TERM $$\n', {
          mode: 0o755,
        });
        expect(probes.tmux()).toEqual({
          status: 'hung',
          code: 'signal SIGTERM',
          spawned: true,
        });

        // 64 * 2^7 = 8 KiB chunk printed 200 times (~1.6 MiB > 1 MiB default maxBuffer -> ENOBUFS).
        writeFileSync(
          join(binDir, 'freeze'),
          `#!/bin/sh
s="xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
i=0
while [ "$i" -lt 7 ]; do s="$s$s"; i=$((i + 1)); done
n=0
while [ "$n" -lt 200 ]; do printf '%s' "$s"; n=$((n + 1)); done
`,
          { mode: 0o755 },
        );
        expect(probes.freeze()).toEqual({
          status: 'hung',
          code: 'ENOBUFS',
          spawned: true,
        });
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses with ran-and-failed wording when tmux -V exits non-zero',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-tmux-exit-'));
      const binDir = join(dir, 'bin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, 'tmux'), '#!/bin/sh\nexit 2\n', {
        mode: 0o755,
      });
      const realPath = process.env['PATH'];
      const realTmp = process.env['TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMPDIR'] = dir;
      try {
        const { stdout, stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: undefined,
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 1000,
          } as never),
        );
        expect(process.exitCode).toBe(3);
        const expected =
          'tmux could not be probed (exit 2) — the binary ran and failed, ' +
          'so it is installed but not usable here. Fix the installation; ' +
          'rendering claims stay argued from the code until it answers.';
        expect(stderr).toContain(expected);
        expect(stderr).not.toContain('could not spawn it');
        expect(stderr).not.toContain('tmux is not installed');
        expect(JSON.parse(stdout.trim())).toEqual({
          captured: false,
          evidence: 'none',
          reason: expected,
        });
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmp === undefined) delete process.env['TMPDIR'];
        else process.env['TMPDIR'] = realTmp;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses with could-not-spawn wording when tmux -V fails to spawn with a non-ENOENT error',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-tmux-eacces-'));
      const binDir = join(dir, 'bin');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, 'tmux'), NON_ENOENT_SPAWN_FAIL_SHIM, {
        mode: 0o755,
      });
      const realPath = process.env['PATH'];
      const realTmp = process.env['TMPDIR'];
      process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
      process.env['TMPDIR'] = dir;
      try {
        const { stdout, stderr } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: undefined,
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 1000,
          } as never),
        );
        expect(process.exitCode).toBe(3);
        const expected =
          'tmux could not be probed (EACCES) — the binary may be installed; ' +
          'this host could not spawn it. Retry once the condition clears; ' +
          'rendering claims stay argued from the code until it answers.';
        expect(stderr).toContain(expected);
        expect(stderr).not.toContain('ran and failed');
        expect(stderr).not.toContain('Fix the installation');
        expect(stderr).not.toContain('tmux is not installed');
        expect(JSON.parse(stdout.trim())).toEqual({
          captured: false,
          evidence: 'none',
          reason: expected,
        });
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        if (realTmp === undefined) delete process.env['TMPDIR'];
        else process.env['TMPDIR'] = realTmp;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('distinguishes spawned: true and spawned: false tmux refusal wordings via the probes seam', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'capture-tui-tmux-seam-'));
    try {
      probes.tmux = () =>
        ({ status: 'hung', code: 'exit 7', spawned: true }) as const;
      const ranFailed = await withStdio(() =>
        runCaptureTui({
          command: 'printf hi',
          cwd: dir,
          cols: 80,
          rows: 24,
          settleMs: 0,
          until: undefined,
          keys: undefined,
          out: join(dir, 'cap-ran'),
          timeoutMs: 1000,
        } as never),
      );
      expect(process.exitCode).toBe(3);
      const expectedRanFailed =
        'tmux could not be probed (exit 7) — the binary ran and failed, ' +
        'so it is installed but not usable here. Fix the installation; ' +
        'rendering claims stay argued from the code until it answers.';
      expect(ranFailed.stderr).toContain(expectedRanFailed);
      expect(ranFailed.stderr).not.toContain('could not spawn it');
      expect(JSON.parse(ranFailed.stdout.trim())).toEqual({
        captured: false,
        evidence: 'none',
        reason: expectedRanFailed,
      });

      process.exitCode = undefined;
      probes.tmux = () =>
        ({ status: 'hung', code: 'EMFILE', spawned: false }) as const;
      const spawnFailed = await withStdio(() =>
        runCaptureTui({
          command: 'printf hi',
          cwd: dir,
          cols: 80,
          rows: 24,
          settleMs: 0,
          until: undefined,
          keys: undefined,
          out: join(dir, 'cap-spawn'),
          timeoutMs: 1000,
        } as never),
      );
      expect(process.exitCode).toBe(3);
      const expectedSpawnFailed =
        'tmux could not be probed (EMFILE) — the binary may be installed; ' +
        'this host could not spawn it. Retry once the condition clears; ' +
        'rendering claims stay argued from the code until it answers.';
      expect(spawnFailed.stderr).toContain(expectedSpawnFailed);
      expect(spawnFailed.stderr).not.toContain('ran and failed');
      expect(spawnFailed.stderr).not.toContain('Fix the installation');
      expect(JSON.parse(spawnFailed.stdout.trim())).toEqual({
        captured: false,
        evidence: 'none',
        reason: expectedSpawnFailed,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'degrades with ran-and-failed wording when freeze --help exits non-zero',
    async () => {
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-freeze-exit-'));
      writeFakeTmux(dir);
      const freezeBin = join(dir, 'fakebin', 'freeze');
      writeFileSync(freezeBin, '#!/bin/sh\nexit 2\n', { mode: 0o755 });
      const realPath = process.env['PATH'];
      process.env['PATH'] = `${join(dir, 'fakebin')}:${realPath ?? ''}`;
      freezeRender.bin = freezeBin;
      try {
        const { stdout } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        expect(JSON.parse(stdout.trim()).captured).toBe(true);
        const manifest = JSON.parse(
          readFileSync(join(dir, 'cap.json'), 'utf8'),
        );
        expect(manifest.evidence).toBe('ans-only');
        expect(manifest.degradedBecause).toContain(
          'freeze could not be probed (exit 2) — it ran and failed, so it is installed but not usable here. .ans text captured, no image rendered',
        );
        expect(manifest.degradedBecause).not.toContain('could not spawn it');
        expect(manifest.degradedBecause).not.toContain(
          'freeze is not installed',
        );
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'degrades with could-not-spawn wording when freeze --help fails to spawn with a non-ENOENT error',
    async () => {
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-freeze-eacces-'));
      writeFakeTmux(dir);
      const freezeBin = join(dir, 'fakebin', 'freeze');
      writeFileSync(freezeBin, NON_ENOENT_SPAWN_FAIL_SHIM, { mode: 0o755 });
      const realPath = process.env['PATH'];
      process.env['PATH'] = `${join(dir, 'fakebin')}:${realPath ?? ''}`;
      freezeRender.bin = freezeBin;
      try {
        const { stdout } = await withStdio(() =>
          runCaptureTui({
            command: 'printf hi',
            cwd: dir,
            cols: 80,
            rows: 24,
            settleMs: 0,
            until: 'MARK',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 10_000,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        expect(JSON.parse(stdout.trim()).captured).toBe(true);
        const manifest = JSON.parse(
          readFileSync(join(dir, 'cap.json'), 'utf8'),
        );
        expect(manifest.evidence).toBe('ans-only');
        expect(manifest.degradedBecause).toContain(
          'freeze could not be probed (EACCES) — it may be installed; this host could not spawn it. .ans text captured, no image rendered',
        );
        expect(manifest.degradedBecause).not.toContain('it ran and failed');
        expect(manifest.degradedBecause).not.toContain(
          'installed but not usable here',
        );
        expect(manifest.degradedBecause).not.toContain(
          'freeze is not installed',
        );
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
