/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import { _resetReplayCacheForTest } from './usageHistoryService.js';
import {
  discoverAndSummarizeUsageWithRust,
  resetUsageScannerForTesting,
  setUsageScannerBinaryResolverForTesting,
  setUsageScannerSpawnForTesting,
} from './usage-scanner.js';

function createFakeSpawn(
  behavior: (
    child: EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: ReturnType<typeof vi.fn>;
    },
  ) => void,
) {
  const spy = vi.fn(() => {
    const emitter = new EventEmitter() as ChildProcess &
      EventEmitter & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        kill: ReturnType<typeof vi.fn>;
      };
    emitter.stdin = new PassThrough();
    emitter.stdout = new PassThrough();
    emitter.stderr = new PassThrough();
    emitter.kill = vi.fn();
    queueMicrotask(() => behavior(emitter));
    return emitter;
  });
  return spy;
}

// Binary-independent: the discovery stream is served by a fake spawn, so this
// runs on every platform lane including those without a vendored helper.
describe('usage-scanner discovery frame keys', () => {
  let tmpHome: string;
  let savedEnv: Record<string, string | undefined>;
  let globalDirSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-usage-disc-keys-'));
    const qwenDir = path.join(tmpHome, '.qwen');
    fs.mkdirSync(qwenDir, { recursive: true });
    globalDirSpy = vi
      .spyOn(Storage, 'getGlobalQwenDir')
      .mockReturnValue(qwenDir);
    savedEnv = {
      QWEN_DISABLE_RUST_USAGE_SCAN: process.env['QWEN_DISABLE_RUST_USAGE_SCAN'],
      QWEN_DISABLE_RUST_SESSION_SCAN:
        process.env['QWEN_DISABLE_RUST_SESSION_SCAN'],
      QWEN_USAGE_DISCOVERY_MIN_DIRS:
        process.env['QWEN_USAGE_DISCOVERY_MIN_DIRS'],
    };
    delete process.env['QWEN_DISABLE_RUST_USAGE_SCAN'];
    delete process.env['QWEN_DISABLE_RUST_SESSION_SCAN'];
    delete process.env['QWEN_USAGE_DISCOVERY_MIN_DIRS'];
    _resetReplayCacheForTest();
    resetUsageScannerForTesting();
    setUsageScannerBinaryResolverForTesting(() => '/fake/qwen-session-scan');
  });

  afterEach(() => {
    globalDirSpy.mockRestore();
    resetUsageScannerForTesting();
    _resetReplayCacheForTest();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('keys dir_err by occurrence and shares the idx key across disc and file frames', async () => {
    // dir_err carries no identity: the helper may report the same directory
    // twice and both must be appended. Keying it by directory name would make
    // the machine reject the second frame and resolve null, re-running the
    // whole scan through JS discovery.
    const dupDirErrSpy = createFakeSpawn((c) => {
      c.stdout.end(
        '{"version":1,"type":"header"}\n' +
          '{"type":"dir_err","dir":"/p/same","err":"EACCES"}\n' +
          '{"type":"dir_err","dir":"/p/same","err":"EACCES"}\n' +
          '{"type":"done","discovered":0}\n',
      );
      c.emit('close', 0, null);
    });
    setUsageScannerSpawnForTesting(dupDirErrSpy as unknown as typeof spawn);
    const dupDirErr = await discoverAndSummarizeUsageWithRust({
      projectsDir: '/fake/projects',
    });
    expect(dupDirErr).not.toBeNull();
    expect(dupDirErr!.dirErrors).toEqual([
      { dir: '/p/same', error: 'EACCES' },
      { dir: '/p/same', error: 'EACCES' },
    ]);

    // disc and file share one index space, so a repeated idx must fail closed
    // rather than overwrite the earlier entry. A per-frame-unique key would
    // silently accept the duplicate.
    const dupIdxSpy = createFakeSpawn((c) => {
      c.stdout.end(
        '{"version":1,"type":"header"}\n' +
          '{"type":"disc","idx":0,"path":"/p/a.jsonl","reg":true,"size":10,"mtimeMs":100,"ms":0,"mn":100000000,"st":"unchanged"}\n' +
          '{"type":"disc","idx":0,"path":"/p/a.jsonl","reg":true,"size":10,"mtimeMs":100,"ms":0,"mn":100000000,"st":"unchanged"}\n' +
          '{"type":"done","discovered":1}\n',
      );
      c.emit('close', 0, null);
    });
    setUsageScannerSpawnForTesting(dupIdxSpy as unknown as typeof spawn);
    expect(
      await discoverAndSummarizeUsageWithRust({
        projectsDir: '/fake/projects',
      }),
    ).toBeNull();
    // Protocol mismatch must not retire the binary.
    expect(
      await discoverAndSummarizeUsageWithRust({
        projectsDir: '/fake/projects',
      }),
    ).toBeNull();
    expect(dupIdxSpy).toHaveBeenCalledTimes(2);

    // The shared index space has to be exercised across the two frame types,
    // not just within `disc`: keying the file branch separately would let a
    // `file` frame overwrite the slot a `disc` frame already claimed, keeping
    // entriesByIdx.size equal to `discovered` so the post-done count passes.
    let crossKindChild: { kill: ReturnType<typeof vi.fn> } | undefined;
    const crossKindSpy = createFakeSpawn((c) => {
      crossKindChild = c;
      c.stdout.end(
        '{"version":1,"type":"header"}\n' +
          '{"type":"disc","idx":0,"path":"/p/a.jsonl","reg":true,"size":10,"mtimeMs":100,"ms":0,"mn":100000000,"st":"unchanged"}\n' +
          '{"type":"file","idx":0,"path":"/p/a.jsonl","reg":true,"size":10,"mtimeMs":100,"ms":0,"mn":100000000,"status":"empty"}\n' +
          '{"type":"done","discovered":1}\n',
      );
      c.emit('close', 0, null);
    });
    setUsageScannerSpawnForTesting(crossKindSpy as unknown as typeof spawn);
    expect(
      await discoverAndSummarizeUsageWithRust({
        projectsDir: '/fake/projects',
      }),
    ).toBeNull();
    expect(crossKindChild?.kill).toHaveBeenCalledWith('SIGKILL');

    // Positive control for the fixture above. `null` + SIGKILL is also what a
    // malformed frame produces, and parsing happens before the shared-key
    // check — so if parseRustUsageMeta ever grows a required field, the case
    // above would stop discriminating without going red. The same file frame
    // with no preceding disc must resolve non-null.
    const fileOnlySpy = createFakeSpawn((c) => {
      c.stdout.end(
        '{"version":1,"type":"header"}\n' +
          '{"type":"file","idx":0,"path":"/p/a.jsonl","reg":true,"size":10,"mtimeMs":100,"ms":0,"mn":100000000,"status":"empty"}\n' +
          '{"type":"done","discovered":1}\n',
      );
      c.emit('close', 0, null);
    });
    setUsageScannerSpawnForTesting(fileOnlySpy as unknown as typeof spawn);
    const fileOnly = await discoverAndSummarizeUsageWithRust({
      projectsDir: '/fake/projects',
    });
    expect(fileOnly).not.toBeNull();
    expect(fileOnly!.entries).toHaveLength(1);

    // Same control for the disc frame: the duplicate-index case and the disc
    // leg of the cross-kind case also assert `null`, and the disc `st` branch
    // rejects before parseRustUsageMeta is reached, so the file control above
    // does not guard them. A lone disc frame must resolve non-null.
    const discOnlySpy = createFakeSpawn((c) => {
      c.stdout.end(
        '{"version":1,"type":"header"}\n' +
          '{"type":"disc","idx":0,"path":"/p/a.jsonl","reg":true,"size":10,"mtimeMs":100,"ms":0,"mn":100000000,"st":"unchanged"}\n' +
          '{"type":"done","discovered":1}\n',
      );
      c.emit('close', 0, null);
    });
    setUsageScannerSpawnForTesting(discOnlySpy as unknown as typeof spawn);
    const discOnly = await discoverAndSummarizeUsageWithRust({
      projectsDir: '/fake/projects',
    });
    expect(discOnly).not.toBeNull();
    expect(discOnly!.entries).toHaveLength(1);
  });
});
