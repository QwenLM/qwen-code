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
import { probes, runCaptureTui } from './capture-tui.js';

async function withSilentStdio(fn: () => Promise<void>): Promise<void> {
  const outSpy = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation(() => true);
  const errSpy = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation(() => true);
  try {
    await fn();
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

async function runWithVersionedFakeTmux(
  versionBanner: string,
): Promise<{ degradedBecause: string; captureArgvs: string[][] }> {
  probes.tmux = () => ({ status: 'ok', out: versionBanner }) as const;
  probes.freeze = () => ({ status: 'absent' }) as const;
  const realPath = process.env['PATH'];
  const dir = mkdtempSync(join(tmpdir(), 'capture-tui-pad-'));
  const binDir = join(dir, 'fakebin');
  mkdirSync(binDir, { recursive: true });
  const captureLog = join(dir, 'capture-pane.log');
  const escapedLog = captureLog.replaceAll("'", "'\\''");
  const escapedBanner = versionBanner.replaceAll("'", "'\\''");
  writeFileSync(
    join(binDir, 'tmux'),
    `#!/bin/sh
[ "$1" = "-V" ] && { printf '%s\\n' '${escapedBanner}'; exit 0; }
for a in "$@"; do
  if [ "$a" = "new-session" ]; then
    s=$(printf '%s\\n' "$@" | grep -o "/[^']*qwen-capture-ready-[0-9a-f-]*" | head -1)
    [ -n "$s" ] && : > "$s"
    exit 0
  fi
  if [ "$a" = "kill-server" ]; then exit 0; fi
  if [ "$a" = "capture-pane" ]; then
    printf '%s\\n' "$*" >> '${escapedLog}'
    printf 'HELLO\\n'
    exit 0
  fi
done
exit 0
`,
    { mode: 0o755 },
  );
  process.env['PATH'] = `${binDir}:${realPath ?? ''}`;
  try {
    await withSilentStdio(() =>
      runCaptureTui({
        command: 'printf hi',
        cwd: dir,
        cols: 80,
        rows: 24,
        settleMs: 0,
        until: undefined,
        keys: undefined,
        out: join(dir, 'cap'),
        timeoutMs: 2_500,
      } as never),
    );
    expect(process.exitCode).toBeUndefined();
    const manifest = JSON.parse(readFileSync(join(dir, 'cap.json'), 'utf8'));
    const captureArgvs = readFileSync(captureLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(' '));
    expect(captureArgvs.length).toBeGreaterThan(0);
    return {
      degradedBecause: String(manifest.degradedBecause ?? ''),
      captureArgvs,
    };
  } finally {
    if (realPath === undefined) delete process.env['PATH'];
    else process.env['PATH'] = realPath;
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('capture-tui padding-tmux degradation (probe seam)', () => {
  const realTmux = probes.tmux;
  const realFreeze = probes.freeze;

  beforeEach(() => {
    process.exitCode = undefined;
  });

  afterEach(() => {
    probes.tmux = realTmux;
    probes.freeze = realFreeze;
    process.exitCode = undefined;
  });

  it.skipIf(process.platform === 'win32')(
    'omits -N and records the single-prefixed padding degradation on tmux 3.2a across every POSIX lane',
    async () => {
      const { degradedBecause, captureArgvs } =
        await runWithVersionedFakeTmux('tmux 3.2a');
      expect(degradedBecause).toContain(
        'tmux 3.2a pads capture-pane -N to the grid allocation',
      );
      expect(degradedBecause).not.toContain('tmux tmux');
      for (const tokens of captureArgvs) {
        expect(tokens).not.toContain('-N');
        expect(tokens).not.toContain('-T');
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'keeps -N and omits the padding degradation on non-padding tmux 3.3',
    async () => {
      const { degradedBecause, captureArgvs } =
        await runWithVersionedFakeTmux('tmux 3.3');
      expect(degradedBecause).not.toContain('pads capture-pane -N');
      for (const tokens of captureArgvs) {
        expect(tokens).toContain('-N');
        expect(tokens).not.toContain('-T');
      }
    },
  );
});
