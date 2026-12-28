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

describe('capture-tui until-timeout reported poll window (probe seam)', () => {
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
    'reports the remaining until-poll window, not the full budget, after --ready consumes part of the shared deadline',
    async () => {
      // Pin the reported search window when --ready consumes part of the shared
      // deadline and --until times out: substituting args.timeoutMs (2500)
      // overstates the window actually spent polling --until.
      probes.tmux = () => ({ status: 'ok', out: 'tmux 3.9' }) as const;
      probes.freeze = () => ({ status: 'absent' }) as const;
      const realPath = process.env['PATH'];
      const dir = mkdtempSync(join(tmpdir(), 'capture-tui-until-window-'));
      const binDir = join(dir, 'fakebin');
      mkdirSync(binDir, { recursive: true });
      const countFile = join(dir, 'polls').replaceAll("'", "'\\''");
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
n=0
[ -f '${countFile}' ] && n=$(cat '${countFile}')
n=$((n + 1))
printf '%s' "$n" > '${countFile}'
if [ "$n" -ge 4 ]; then
  printf 'GATE-OPEN\\n'
else
  printf 'BOOTING\\n'
fi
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
            ready: 'GATE-OPEN',
            until: 'NEVER-MATCHES',
            keys: undefined,
            out: join(dir, 'cap'),
            timeoutMs: 2500,
          } as never),
        );
        expect(process.exitCode).toBeUndefined();
        const manifest = JSON.parse(
          readFileSync(join(dir, 'cap.json'), 'utf8'),
        );
        expect(manifest.settledBy).toBe('timeout');
        expect(manifest.timeoutMs).toBe(2500);
        const untilMatch = String(manifest.degradedBecause ?? '').match(
          /--until never matched within (\d+(?:\.\d+)?)ms of the 2500ms budget/,
        );
        expect(untilMatch).not.toBeNull();
        const reportedUntilMs = Number(untilMatch?.[1]);
        expect(reportedUntilMs).toBeGreaterThan(0);
        expect(reportedUntilMs).toBeLessThan(2000);
      } finally {
        if (realPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = realPath;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
