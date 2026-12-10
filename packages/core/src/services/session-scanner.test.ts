/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionService } from './sessionService.js';
import {
  resetPrCommandScannerForTesting,
  scanPrCommandsWithRust,
  setPrCommandScannerSpawnForTesting,
  type PrCommandScannerSpawn,
} from './pr-command-scanner.js';
import {
  resetSessionArtifactScannerForTesting,
  scanSessionArtifactsBatchWithRust,
  setSessionArtifactScanSpawnForTesting,
  type SessionArtifactScanSpawn,
} from './session-artifact-scanner.js';
import {
  resetSessionSearchScannerForTesting,
  searchSessionsWithRust,
  setSessionSearchSpawnForTesting,
  type SessionSearchSpawn,
} from './session-search-scanner.js';
import {
  aggregateTokenUsageMonthWithRust,
  discoverAndSummarizeUsageWithRust,
  resetUsageScannerForTesting,
  setUsageScannerSpawnForTesting,
  summarizeUsageTranscriptsWithRust,
  type UsageScannerSpawn,
} from './usage-scanner.js';
import {
  forEachPrunedTranscriptLine,
  getRustSessionScanMinFiles,
  getRustTranscriptIndexMinBytes,
  inspectSessionScannerHealth,
  isRustSessionScanDisabled,
  isRustTranscriptIndexDisabled,
  recordSessionScannerOutcome,
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
  RUST_TRANSCRIPT_PRUNE_DEFAULT_MIN_BYTES,
  RustTranscriptLineTooLargeError,
  scanCatalogWithRust,
  scanProjectIdsWithRust,
  sessionScannerPath,
  setSessionScannerExecFileForTesting,
  setSessionScannerSpawnForTesting,
  verifyTranscriptPrefixWithRust,
  type SessionScannerExecFile,
  type SessionScannerSpawn,
} from './session-scanner.js';
import {
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from './session-title-sidecar.js';

const scannerLoggerMocks = vi.hoisted(() => ({
  debug: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  return {
    ...actual,
    createDebugLogger: (tag?: string) => {
      const logger = actual.createDebugLogger(tag);
      if (tag !== 'SESSION_SCANNER') return logger;
      return {
        ...logger,
        debug: (...args: unknown[]) => {
          scannerLoggerMocks.debug(...args);
          logger.debug(...args);
        },
        warn: (...args: unknown[]) => {
          scannerLoggerMocks.warn(...args);
          logger.warn(...args);
        },
      };
    },
  };
});

const hasLocalScanner = resolveSessionScanner() !== undefined;

describe('session-scanner helper resolution', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetSessionScannerCacheForTesting();
  });

  it('computes platform-scoped vendor paths for supported targets', () => {
    expect(sessionScannerPath('linux', 'x64')).toMatch(
      /vendor[/\\]session-scan[/\\]x64-linux[/\\]qwen-session-scan$/,
    );
    expect(sessionScannerPath('linux', 'arm64')).toMatch(
      /vendor[/\\]session-scan[/\\]arm64-linux[/\\]qwen-session-scan$/,
    );
    expect(sessionScannerPath('linux', 'riscv64')).toMatch(
      /vendor[/\\]session-scan[/\\]riscv64-linux[/\\]qwen-session-scan$/,
    );
    expect(sessionScannerPath('darwin', 'arm64')).toMatch(
      /vendor[/\\]session-scan[/\\]arm64-darwin[/\\]qwen-session-scan$/,
    );
    expect(sessionScannerPath('win32', 'x64')).toMatch(
      /vendor[/\\]session-scan[/\\]x64-win32[/\\]qwen-session-scan\.exe$/,
    );
    expect(sessionScannerPath('freebsd', 'x64')).toBeUndefined();
  });

  it('ships valid executable prebuilt helpers for x64-linux, arm64-linux, riscv64-linux, and arm64-darwin', () => {
    const hasElf64PtInterp = (binary: Buffer): boolean => {
      if (binary.length < 64) return false;
      const phoff = Number(binary.readBigUInt64LE(32));
      const phentsize = binary.readUInt16LE(54);
      const phnum = binary.readUInt16LE(56);
      for (let i = 0; i < phnum; i += 1) {
        const offset = phoff + i * phentsize;
        if (offset + 4 <= binary.length && binary.readUInt32LE(offset) === 3) {
          return true;
        }
      }
      return false;
    };

    for (const [arch, machine, expectStatic] of [
      ['x64', 62, false],
      ['arm64', 183, false],
      ['riscv64', 243, true],
    ] as const) {
      const linuxBinary = sessionScannerPath('linux', arch);
      expect(linuxBinary).toBeDefined();
      const binaryBytes = fs.readFileSync(linuxBinary!);
      const linuxHeader = binaryBytes.subarray(0, 20);
      expect([...linuxHeader.subarray(0, 4)]).toEqual([0x7f, 0x45, 0x4c, 0x46]);
      expect(linuxHeader[4]).toBe(2);
      expect(linuxHeader[5]).toBe(1);
      expect(linuxHeader.readUInt16LE(18)).toBe(machine);
      expect(hasElf64PtInterp(binaryBytes)).toBe(!expectStatic);
      if (process.platform !== 'win32') {
        expect(fs.statSync(linuxBinary!).mode & 0o111).not.toBe(0);
      }
    }

    const darwinBinary = sessionScannerPath('darwin', 'arm64');
    expect(darwinBinary).toBeDefined();
    const darwinHeader = fs.readFileSync(darwinBinary!).subarray(0, 8);
    expect([...darwinHeader.subarray(0, 4)]).toEqual([0xcf, 0xfa, 0xed, 0xfe]);
    expect(darwinHeader.readUInt32LE(4)).toBe(0x0100000c);
    if (process.platform !== 'win32') {
      expect(fs.statSync(darwinBinary!).mode & 0o111).not.toBe(0);
    }
  });

  it('honors QWEN_DISABLE_RUST_SESSION_SCAN and QWEN_SESSION_SCAN_MIN_FILES', () => {
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '1');
    expect(isRustSessionScanDisabled()).toBe(true);
    expect(resolveSessionScanner()).toBeUndefined();

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', '0');
    expect(getRustSessionScanMinFiles()).toBe(0);

    vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', 'invalid');
    expect(getRustSessionScanMinFiles()).toBe(32);
  });

  it('returns undefined when binary path is missing or relative', async () => {
    expect(resolveSessionScanner('relative/path')).toBeUndefined();
    expect(
      resolveSessionScanner('/nonexistent/qwen-session-scan'),
    ).toBeUndefined();
    expect(
      await scanCatalogWithRust('/tmp', {
        binaryPath: '/nonexistent/qwen-session-scan',
      }),
    ).toBeUndefined();
    expect(
      await scanProjectIdsWithRust('/tmp', {
        binaryPath: '/nonexistent/qwen-session-scan',
      }),
    ).toBeUndefined();
  });

  it('reports native session-scan health for available, missing, disabled, and unsupported states', () => {
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', '/nonexistent/qwen-session-scan');
    const missing = inspectSessionScannerHealth();
    expect(missing.available).toBe(false);
    expect(missing.disabled).toBe(false);
    expect(missing.expectedPath).toBe('/nonexistent/qwen-session-scan');

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '1');
    const disabled = inspectSessionScannerHealth();
    expect(disabled.available).toBe(false);
    expect(disabled.disabled).toBe(true);
    // The opt-out returns before resolving the install layout, so it reports
    // only an explicit override, never a probed default path.
    expect(disabled.expectedPath).toBe('/nonexistent/qwen-session-scan');
    expect(disabled.resolvedPath).toBeUndefined();
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', '');
    expect(inspectSessionScannerHealth().expectedPath).toBeUndefined();

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', '');
    const unsupported = inspectSessionScannerHealth('freebsd', 'x64');
    expect(unsupported).toEqual({
      available: false,
      disabled: false,
      sessionScanShipped: false,
    });
    for (const [plat, arch] of [
      ['win32', 'x64'],
      ['darwin', 'x64'],
    ] as const) {
      const noPrebuilt = inspectSessionScannerHealth(plat, arch);
      expect(noPrebuilt).toMatchObject({
        disabled: false,
        sessionScanShipped: false,
      });
      expect(noPrebuilt.expectedPackage).toBeUndefined();
      expect(noPrebuilt.expectedPath).toBeUndefined();
    }

    if (hasLocalScanner) {
      const available = inspectSessionScannerHealth();
      expect(available.available).toBe(true);
      expect(available.disabled).toBe(false);
      expect(available.sessionScanShipped).toBe(true);
      expect(available.resolvedPath).toBeDefined();
    }
  });

  it('names every shipping target as shipped with its platform package', () => {
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', '');
    // Mirrors scripts/release-packages.mjs requiredTools; the set-equality
    // guard lives in scripts/tests/session-scan-prebuilt-targets.test.js.
    for (const [plat, arch, pkg] of [
      ['linux', 'x64', '@qwen-code/native-linux-x64'],
      ['linux', 'arm64', '@qwen-code/native-linux-arm64'],
      ['linux', 'riscv64', '@qwen-code/native-linux-riscv64'],
      ['darwin', 'arm64', '@qwen-code/native-darwin-arm64'],
    ] as const) {
      const health = inspectSessionScannerHealth(plat, arch);
      expect(health.sessionScanShipped).toBe(true);
      expect(health.expectedPackage).toBe(pkg);
    }
  });

  it.skipIf(process.platform === 'win32')(
    'does not chmod a deliberately non-executable override during a health probe',
    () => {
      const dir = fs.mkdtempSync(path.join(tmpdir(), 'scan-health-mode-'));
      try {
        const override = path.join(dir, 'qwen-session-scan');
        fs.writeFileSync(override, '#!/bin/sh\nexit 0\n');
        fs.chmodSync(override, 0o600);
        vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
        vi.stubEnv('QWEN_SESSION_SCAN_BIN', override);

        const health = inspectSessionScannerHealth();

        // The probe reports the candidate without granting execute bits;
        // an execution failure later marks it through failedBinaryPaths.
        expect(health.expectedPath).toBe(override);
        expect(health.available).toBe(true);
        expect(fs.statSync(override).mode & 0o777).toBe(0o600);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('pins Linux x86_64, aarch64, and riscv64 O_NOFOLLOW literals in session-scan source', () => {
    const rsPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../vendor/session-scan/src/platform.rs',
    );
    const source = fs.readFileSync(rsPath, 'utf8');
    expect(source).toMatch(
      /target_arch = "x86_64"\)\)\]\r?\nconst OPEN_SAFE_FLAGS: i32 = (?:0x20000|0o400000) \| (?:0x800|0o4000);/,
    );
    expect(source).toMatch(
      /target_arch = "aarch64"\)\)\]\r?\nconst OPEN_SAFE_FLAGS: i32 = (?:0x8000|0o100000) \| (?:0x800|0o4000);/,
    );
    expect(source).toMatch(
      /target_arch = "riscv64"\)\)\]\r?\nconst OPEN_SAFE_FLAGS: i32 = (?:0x20000|0o400000) \| (?:0x800|0o4000);/,
    );
  });

  it.skipIf(!hasLocalScanner)(
    'stamps the local helper binary with the exact sha256 of the session-scan Cargo source tree',
    () => {
      const binary = resolveSessionScanner()!;
      const crateDir = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '../../vendor/session-scan',
      );
      const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
      const files: string[] = ['Cargo.toml', 'Cargo.lock'];
      for (const manifest of files) {
        const mst = fs.lstatSync(path.join(crateDir, manifest));
        expect(mst.isSymbolicLink()).toBe(false);
        expect(mst.isFile()).toBe(true);
      }
      const srcRoot = path.join(crateDir, 'src');
      const srcRootSt = fs.lstatSync(srcRoot);
      expect(srcRootSt.isSymbolicLink()).toBe(false);
      expect(srcRootSt.isDirectory()).toBe(true);
      const walk = (absDir: string, relDir: string) => {
        for (const entry of fs.readdirSync(absDir).sort(cmp)) {
          const absPath = path.join(absDir, entry);
          const relPath = `${relDir}/${entry}`;
          const st = fs.lstatSync(absPath);
          expect(st.isSymbolicLink()).toBe(false);
          if (st.isDirectory()) {
            walk(absPath, relPath);
          } else if (st.isFile() && entry.endsWith('.rs')) {
            files.push(relPath);
          }
        }
      };
      walk(srcRoot, 'src');
      files.sort(cmp);
      expect(files).toContain('src/main.rs');
      expect(files.filter((f) => f.endsWith('.rs')).length).toBeGreaterThan(1);

      const hash = createHash('sha256');
      for (const relPath of files) {
        const content = fs.readFileSync(path.join(crateDir, relPath));
        hash.update(relPath, 'utf8');
        hash.update('\0');
        hash.update(String(content.byteLength), 'utf8');
        hash.update('\0');
        hash.update(content);
        hash.update('\0');
      }
      const expectedSha = hash.digest('hex');
      const stampedSha = execFileSync(binary, ['--source-sha256'], {
        encoding: 'utf8',
      }).trim();
      expect(stampedSha).toBe(expectedSha);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'caches permanent exit-126, exit-127, and EPERM failures without poisoning transient exit-1 errors and aborts mid-flight',
    async () => {
      const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-life-'));
      try {
        for (const exitCode of [126, 127]) {
          const countFile = path.join(dir, `count${exitCode}`);
          const bin = path.join(dir, `fail${exitCode}.sh`);
          fs.writeFileSync(
            bin,
            `#!/bin/sh\necho x >> ${JSON.stringify(countFile)}\nexit ${exitCode}\n`,
            { mode: 0o755 },
          );
          expect(
            await scanCatalogWithRust(dir, { binaryPath: bin }),
          ).toBeUndefined();
          expect(
            await scanCatalogWithRust(dir, { binaryPath: bin }),
          ).toBeUndefined();
          expect(
            fs.readFileSync(countFile, 'utf8').trim().split('\n'),
          ).toHaveLength(1);
        }

        const binEperm = path.join(dir, 'fail-eperm.sh');
        fs.writeFileSync(binEperm, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        let epermCalls = 0;
        const fakeExecFile = ((
          _file: string,
          _args: readonly string[],
          _opts: unknown,
          cb: (error: Error | null, stdout: string) => void,
        ) => {
          epermCalls += 1;
          const err = Object.assign(new Error('spawn EPERM'), {
            code: 'EPERM',
          });
          cb(err, '');
          return undefined as never;
        }) as unknown as SessionScannerExecFile;
        setSessionScannerExecFileForTesting(fakeExecFile);
        try {
          expect(
            await scanCatalogWithRust(dir, { binaryPath: binEperm }),
          ).toBeUndefined();
          expect(
            await scanCatalogWithRust(dir, { binaryPath: binEperm }),
          ).toBeUndefined();
          expect(epermCalls).toBe(1);
        } finally {
          setSessionScannerExecFileForTesting(undefined);
        }

        const count1 = path.join(dir, 'count1');
        const bin1 = path.join(dir, 'fail1.sh');
        fs.writeFileSync(
          bin1,
          `#!/bin/sh\necho x >> ${JSON.stringify(count1)}\nexit 1\n`,
          { mode: 0o755 },
        );
        expect(
          await scanCatalogWithRust(dir, { binaryPath: bin1 }),
        ).toBeUndefined();
        expect(
          await scanCatalogWithRust(dir, { binaryPath: bin1 }),
        ).toBeUndefined();
        expect(fs.readFileSync(count1, 'utf8').trim().split('\n')).toHaveLength(
          2,
        );

        const slowBin = path.join(dir, 'slow.sh');
        fs.writeFileSync(slowBin, '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
        const ac = new AbortController();
        const reason = new Error('mid-flight-abort');
        setTimeout(() => ac.abort(reason), 50);
        await expect(
          scanCatalogWithRust(dir, { binaryPath: slowBin, signal: ac.signal }),
        ).rejects.toBe(reason);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  const EMPTY_CATALOG_JSON = JSON.stringify({
    version: 1,
    truncated: false,
    entries: [],
  });
  const makeSigtermError = () =>
    Object.assign(new Error('timeout'), {
      killed: true,
      signal: 'SIGTERM',
      code: null,
    });
  const makeEmptySigkillError = () =>
    Object.assign(new Error('killed'), {
      killed: false,
      signal: 'SIGKILL',
      code: null,
    });
  type ScanExecCb = (error: Error | null, stdout: string) => void;
  type ScanExecHandler = (
    args: readonly string[],
    opts: { timeout?: number; signal?: AbortSignal },
    cb: ScanExecCb,
  ) => unknown;
  const makeScanExecFile = (handlers: {
    probe: ScanExecHandler;
    scan: ScanExecHandler;
  }): SessionScannerExecFile =>
    ((
      _file: string,
      args: readonly string[],
      opts: { timeout?: number; signal?: AbortSignal },
      cb: ScanExecCb,
    ) =>
      args[0] === '--source-sha256'
        ? handlers.probe(args, opts, cb)
        : handlers.scan(args, opts, cb)) as unknown as SessionScannerExecFile;
  const armCooldown = async (dir: string, bin: string) => {
    expect(await scanCatalogWithRust(dir, { binaryPath: bin })).toBeUndefined();
    expect(await scanCatalogWithRust(dir, { binaryPath: bin })).toBeUndefined();
  };
  const growBackoffTo480s = async (dir: string, bin: string) => {
    await armCooldown(dir, bin);
    for (const stepMs of [60_001, 120_001, 240_001]) {
      vi.advanceTimersByTime(stepMs);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
    }
  };

  it('cools down after repeated transient failures, falls back immediately on the request path, and recovers via a background health probe with exponential backoff', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-cooldown-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T06:00:00.000Z'));
    try {
      let mode: 'sigterm' | 'ok' = 'sigterm';
      let calls = 0;
      let probeCalls = 0;
      const respond = (cb: ScanExecCb) =>
        mode === 'sigterm'
          ? cb(makeSigtermError(), '')
          : cb(null, EMPTY_CATALOG_JSON);

      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (_args, _opts, cb) => {
            calls += 1;
            probeCalls += 1;
            respond(cb);
          },
          scan: (_args, _opts, cb) => {
            calls += 1;
            respond(cb);
          },
        }),
      );

      // 1st transient failure does not arm cooldown; a following success resets count.
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(calls).toBe(1);
      mode = 'ok';
      expect(await scanCatalogWithRust(dir, { binaryPath: bin })).toEqual({
        truncated: false,
        entries: [],
      });
      expect(calls).toBe(2);

      // Two consecutive SIGTERM failures arm the 60s cooldown.
      mode = 'sigterm';
      await armCooldown(dir, bin);
      expect(calls).toBe(4);

      // Calls during cooldown short-circuit without spawning the helper.
      vi.advanceTimersByTime(30_000);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(calls).toBe(4);

      // Caller-aborted signals still reject during cooldown.
      const aborted = new AbortController();
      const abortReason = new Error('aborted-during-cooldown');
      aborted.abort(abortReason);
      await expect(
        scanCatalogWithRust(dir, { binaryPath: bin, signal: aborted.signal }),
      ).rejects.toBe(abortReason);
      expect(calls).toBe(4);

      // After cooldown expires the request still falls back to JS immediately;
      // a single detached background health probe (--source-sha256) runs off the
      // request path. It fails again (SIGTERM) so cooldown re-arms with doubled
      // backoff (60s -> 120s). The request never waits out the probe.
      vi.advanceTimersByTime(30_001);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(calls).toBe(5);
      expect(probeCalls).toBe(1);
      // A request during the re-armed 120s cooldown does not spawn another probe.
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(calls).toBe(5);
      expect(probeCalls).toBe(1);

      // Exponential backoff: each expired-cooldown probe failure doubles the
      // wait (120s -> 240s -> 480s), capped at 10min.
      vi.advanceTimersByTime(120_001);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(2);
      vi.advanceTimersByTime(240_001);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(3);

      // Once the helper is healthy again, the next expired-cooldown background
      // probe succeeds and clears the probed key's cooldown (backoff credit
      // retained); the triggering request still fell back, but the following
      // request uses the native helper again.
      vi.advanceTimersByTime(480_001);
      mode = 'ok';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(4);
      expect(await scanCatalogWithRust(dir, { binaryPath: bin })).toEqual({
        truncated: false,
        entries: [],
      });
      expect(calls).toBe(9);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('caps exponential backoff at 10min and launches a detached 3s --source-sha256 probe lazily (no persistent timer)', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-backoff-cap-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T08:00:00.000Z'));
    try {
      let calls = 0;
      let probeCalls = 0;
      let unrefCalls = 0;
      let stdioUnrefCalls = 0;
      const probeBuiltinTimeouts: Array<number | undefined> = [];
      const probeArgs: Array<readonly string[]> = [];
      const makeChild = () => ({
        unref: () => {
          unrefCalls += 1;
        },
        stdout: {
          unref: () => {
            stdioUnrefCalls += 1;
          },
        },
        stderr: {
          unref: () => {
            stdioUnrefCalls += 1;
          },
        },
      });
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (args, opts, cb) => {
            calls += 1;
            probeCalls += 1;
            probeArgs.push(args);
            probeBuiltinTimeouts.push(opts.timeout);
            cb(makeSigtermError(), '');
            return makeChild();
          },
          scan: (_args, _opts, cb) => {
            calls += 1;
            cb(makeSigtermError(), '');
            return makeChild();
          },
        }),
      );

      // Arm the initial 60s cooldown with two consecutive SIGTERM failures.
      await armCooldown(dir, bin);
      expect(calls).toBe(2);
      expect(probeCalls).toBe(0);

      // Lazy: merely advancing past the cooldown without a request spawns no
      // probe — there is no persistent timer driving recovery.
      vi.advanceTimersByTime(120_000);
      expect(calls).toBe(2);
      expect(probeCalls).toBe(0);

      // The first request after expiry falls back and launches one detached
      // probe: --source-sha256, no built-in timeout, unref'ed handle + stdio.
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(1);
      expect(probeArgs[0]).toEqual(['--source-sha256']);
      expect(probeBuiltinTimeouts[0]).toBeUndefined();
      expect(unrefCalls).toBe(1);
      expect(stdioUnrefCalls).toBe(2);

      // Each failed probe doubles the wait: 120 -> 240 -> 480 -> 600 (cap).
      for (const [stepMs, expectedProbes] of [
        [120_001, 2],
        [240_001, 3],
        [480_001, 4],
        [600_001, 5],
      ] as const) {
        vi.advanceTimersByTime(stepMs);
        expect(
          await scanCatalogWithRust(dir, { binaryPath: bin }),
        ).toBeUndefined();
        expect(probeCalls).toBe(expectedProbes);
      }

      // The cap holds at exactly 10min: 599999ms after the last failed probe is
      // still cooling (no probe), and 1ms more expires it (probe 6).
      vi.advanceTimersByTime(599_999);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(5);
      vi.advanceTimersByTime(1);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(6);

      // Every probe was detached (handle + both stdio pipes); healthy-path
      // requests never unref.
      expect(unrefCalls).toBe(probeCalls);
      expect(stdioUnrefCalls).toBe(2 * probeCalls);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('clears only the probed key cooldown on a healthy probe, leaving sibling workspaces/subcommands to their own probe cycles', async () => {
    const rootDir = fs.mkdtempSync(
      path.join(tmpdir(), 'qwen-scan-probe-clear-'),
    );
    const dirA = path.join(rootDir, 'a');
    const dirB = path.join(rootDir, 'b');
    fs.mkdirSync(dirA);
    fs.mkdirSync(dirB);
    const bin = path.join(rootDir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T08:10:00.000Z'));
    try {
      const okProjectIds = JSON.stringify({ version: 1, entries: [] });
      let mode: 'sigterm' | 'ok' = 'sigterm';
      let calls = 0;
      let probeCalls = 0;
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (_args, _opts, cb) => {
            calls += 1;
            probeCalls += 1;
            if (mode === 'sigterm') cb(makeSigtermError(), '');
            else cb(null, EMPTY_CATALOG_JSON);
          },
          scan: (args, _opts, cb) => {
            calls += 1;
            if (mode === 'sigterm') cb(makeSigtermError(), '');
            else
              cb(
                null,
                args[0] === 'scan-project-ids'
                  ? okProjectIds
                  : EMPTY_CATALOG_JSON,
              );
          },
        }),
      );

      // Arm cooldowns on two distinct keys for the same binary: scan-catalog in
      // dirA and scan-project-ids in dirB.
      await armCooldown(dirA, bin);
      expect(
        await scanProjectIdsWithRust(dirB, { binaryPath: bin }),
      ).toBeUndefined();
      expect(
        await scanProjectIdsWithRust(dirB, { binaryPath: bin }),
      ).toBeUndefined();
      expect(calls).toBe(4);
      expect(probeCalls).toBe(0);

      // After expiry, a request on dirA falls back and its background probe
      // succeeds, clearing ONLY dirA's cooldown (failure/backoff credit retained)
      // and emitting a scoped healthy-probe debug line.
      scannerLoggerMocks.debug.mockClear();
      vi.advanceTimersByTime(60_001);
      mode = 'ok';
      expect(
        await scanCatalogWithRust(dirA, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(1);
      const healthyLines = scannerLoggerMocks.debug.mock.calls.map((c) =>
        String(c[0] ?? ''),
      );
      expect(
        healthyLines.some(
          (l) =>
            l.includes('health probe healthy') &&
            l.includes(`scan-catalog ${path.resolve(dirA)}`),
        ),
      ).toBe(true);

      // dirB's cooldown survived dirA's probe: dirB still falls back and runs
      // its OWN probe (per-key scoping) rather than being cleared by dirA.
      expect(
        await scanProjectIdsWithRust(dirB, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(2);

      // After dirB's own probe clears its cooldown, the next dirB request runs
      // the helper directly.
      expect(await scanProjectIdsWithRust(dirB, { binaryPath: bin })).toEqual(
        [],
      );
      expect(probeCalls).toBe(2);
      expect(calls).toBe(7);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('retires the binary when a background probe hits a permanent spawn error', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-probe-retire-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T08:20:00.000Z'));
    try {
      let mode: 'sigterm' | 'enoent' = 'sigterm';
      let calls = 0;
      let probeCalls = 0;
      const respond = (cb: ScanExecCb) =>
        mode === 'sigterm'
          ? cb(makeSigtermError(), '')
          : cb(
              Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }),
              '',
            );
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (_args, _opts, cb) => {
            calls += 1;
            probeCalls += 1;
            respond(cb);
          },
          scan: (_args, _opts, cb) => {
            calls += 1;
            respond(cb);
          },
        }),
      );

      await armCooldown(dir, bin);
      expect(resolveSessionScanner(bin)).toBeDefined();
      expect(calls).toBe(2);

      vi.advanceTimersByTime(60_001);
      mode = 'enoent';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(1);
      // The probe's permanent spawn error retires the binary for the process.
      expect(resolveSessionScanner(bin)).toBeUndefined();

      // Further requests never spawn again.
      const callsAfterRetire = calls;
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(calls).toBe(callsAfterRetire);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('arms a flat base cooldown on empty-SIGKILL probes so consecutive kills retire despite the probe/recovery handoff', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-probe-sigkill-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T08:30:00.000Z'));
    try {
      let mode: 'sigterm' | 'sigkill' = 'sigterm';
      let calls = 0;
      let probeCalls = 0;
      const respond = (cb: ScanExecCb) =>
        mode === 'sigterm'
          ? cb(makeSigtermError(), '')
          : cb(makeEmptySigkillError(), '');
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (_args, _opts, cb) => {
            calls += 1;
            probeCalls += 1;
            respond(cb);
          },
          scan: (_args, _opts, cb) => {
            calls += 1;
            respond(cb);
          },
        }),
      );

      // Arm 60s, then grow the backoff to 480s via transient (SIGTERM) probes.
      await growBackoffTo480s(dir, bin);
      expect(probeCalls).toBe(3);
      expect(resolveSessionScanner(bin)).toBeDefined();

      // First empty-SIGKILL probe: streak 1, flat base re-arm (60s) with the
      // grown credit retained — a kill is an external killer, not a slow scan,
      // so it does not ride the exponential ladder (R2-1, R3-1).
      vi.advanceTimersByTime(480_001);
      mode = 'sigkill';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(4);
      expect(resolveSessionScanner(bin)).toBeDefined();

      // The flat 60s re-arm leaves ample headroom: a second kill ~5s after
      // expiry (65s total) still lands inside the 5min window and retires.
      vi.advanceTimersByTime(65_001);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      // Second empty-SIGKILL probe within the window: streak 2 -> retire.
      expect(probeCalls).toBe(5);
      expect(resolveSessionScanner(bin)).toBeUndefined();

      const callsAfterRetire = calls;
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(calls).toBe(callsAfterRetire);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bounds the probe with an unref'ed manual 3s timer and detaches the handle and stdio pipes (no built-in timeout)", async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-probe-budget-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T08:40:00.000Z'));
    try {
      let unrefCalls = 0;
      let stdioUnrefCalls = 0;
      let builtinTimeout: number | undefined;
      const killSignals: string[] = [];
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (_args, opts) => {
            builtinTimeout = opts.timeout;
            return {
              unref: () => {
                unrefCalls += 1;
              },
              stdout: {
                unref: () => {
                  stdioUnrefCalls += 1;
                },
              },
              stderr: {
                unref: () => {
                  stdioUnrefCalls += 1;
                },
              },
              kill: (signal: string) => {
                killSignals.push(signal);
              },
              on: () => {},
            };
          },
          scan: (_args, _opts, cb) => cb(makeSigtermError(), ''),
        }),
      );

      await armCooldown(dir, bin);
      vi.advanceTimersByTime(60_001);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();

      // No built-in timeout option (it keeps a referenced timer); the handle and
      // both stdio pipes are unref'ed so the probe never holds the event loop.
      expect(builtinTimeout).toBeUndefined();
      expect(unrefCalls).toBe(1);
      expect(stdioUnrefCalls).toBe(2);

      // The manual budget timer fires at exactly 3s and kills the probe.
      vi.advanceTimersByTime(2_999);
      expect(killSignals).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(killSignals).toEqual(['SIGTERM']);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retains backoff credit across a healthy probe and grows it on the next request-path failure (R2-7)', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-credit-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T09:00:00.000Z'));
    try {
      let mode: 'sigterm' | 'ok' = 'sigterm';
      let helperCalls = 0;
      let probeCalls = 0;
      const respond = (cb: ScanExecCb) =>
        mode === 'sigterm'
          ? cb(makeSigtermError(), '')
          : cb(null, EMPTY_CATALOG_JSON);
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (_args, _opts, cb) => {
            probeCalls += 1;
            respond(cb);
          },
          scan: (_args, _opts, cb) => {
            helperCalls += 1;
            respond(cb);
          },
        }),
      );

      // Arm 60s, then grow the backoff to 480s via three failed probes.
      await growBackoffTo480s(dir, bin);
      expect(probeCalls).toBe(3);

      // A healthy probe clears the cooldown but retains the 480s credit.
      vi.advanceTimersByTime(480_001);
      mode = 'ok';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(4);

      // One request-path (recovery scan) transient failure re-arms at the grown,
      // doubled-and-capped interval (min(480*2, 600) = 600s), not the base 60s.
      mode = 'sigterm';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      const helperAfterRecovery = helperCalls;
      vi.advanceTimersByTime(599_999);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(helperCalls).toBe(helperAfterRecovery);
      expect(probeCalls).toBe(4);
      vi.advanceTimersByTime(1);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(5);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('single-flights the post-probe recovery scan so a concurrent burst does not all spawn the helper (R2-3)', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-singleflight-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T09:10:00.000Z'));
    try {
      const pending: ScanExecCb[] = [];
      let probeCalls = 0;
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (_args, _opts, cb) => {
            probeCalls += 1;
            cb(null, 'sha');
          },
          scan: (_args, _opts, cb) => {
            pending.push(cb);
          },
        }),
      );

      // Arm cooldown with two transient failures, then let a healthy probe clear
      // it (retaining credit) so the next request is a recovery scan.
      const a = scanCatalogWithRust(dir, { binaryPath: bin });
      const b = scanCatalogWithRust(dir, { binaryPath: bin });
      pending[0](makeSigtermError(), '');
      pending[1](makeSigtermError(), '');
      await a;
      await b;
      vi.advanceTimersByTime(60_001);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(1);

      // A concurrent burst of recovery requests: exactly one spawns the helper
      // (single-flight); the rest fall back immediately without spawning and
      // report 'recovery scan in flight' rather than 'probe in flight'.
      scannerLoggerMocks.debug.mockClear();
      const before = pending.length;
      const burst = Array.from({ length: 5 }, () =>
        scanCatalogWithRust(dir, { binaryPath: bin }),
      );
      expect(pending.length - before).toBe(1);
      const shortCircuitLines = scannerLoggerMocks.debug.mock.calls.map((c) =>
        String(c[0] ?? ''),
      );
      expect(
        shortCircuitLines.some(
          (l) =>
            l.includes('cooldown short-circuit') &&
            l.includes('recovery scan in flight'),
        ),
      ).toBe(true);
      expect(shortCircuitLines.some((l) => l.includes('probe in flight'))).toBe(
        false,
      );

      // The one in-flight recovery scan completes healthy and clears the state.
      pending[pending.length - 1](null, EMPTY_CATALOG_JSON);
      const results = await Promise.all(burst);
      expect(results.filter((r) => r === undefined)).toHaveLength(4);
      expect(results.filter((r) => r !== undefined)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('arms a flat base cooldown on a request-path empty-SIGKILL so consecutive real kills retire across the probe/recovery handoff (R2-1)', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-req-sigkill-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T09:20:00.000Z'));
    try {
      let mode: 'sigterm' | 'sigkill' | 'ok' = 'sigterm';
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (_args, _opts, cb) =>
            mode === 'sigterm' ? cb(makeSigtermError(), '') : cb(null, 'sha'),
          scan: (_args, _opts, cb) => {
            if (mode === 'sigterm') cb(makeSigtermError(), '');
            else if (mode === 'sigkill') cb(makeEmptySigkillError(), '');
            else cb(null, EMPTY_CATALOG_JSON);
          },
        }),
      );

      // Grow the backoff to 480s via failed probes, then a healthy probe retains
      // it. A real empty-SIGKILL scan must arm flat base 60s, not 480s.
      await growBackoffTo480s(dir, bin);
      vi.advanceTimersByTime(480_001);
      mode = 'ok';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();

      // First real empty-SIGKILL recovery scan: streak 1, flat base re-arm (60s)
      // with the grown credit retained (R2-1, R3-1).
      mode = 'sigkill';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(resolveSessionScanner(bin)).toBeDefined();
      // At the 60s expiry a request launches the (healthy) probe, which clears
      // the cooldown without resetting the streak; a recovery kill ~5s later is
      // streak 2, still inside the 5min window, and retires.
      vi.advanceTimersByTime(60_001);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      vi.advanceTimersByTime(5_000);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(resolveSessionScanner(bin)).toBeUndefined();
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not let a healthy spawn-only probe reset the binary-wide SIGKILL streak (R2-2)', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-probe-streak-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T09:30:00.000Z'));
    try {
      let mode: 'sigterm' | 'sigkill' | 'ok' = 'sigterm';
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (_args, _opts, cb) => cb(null, 'sha'),
          scan: (_args, _opts, cb) => {
            if (mode === 'sigterm') cb(makeSigtermError(), '');
            else if (mode === 'sigkill') cb(makeEmptySigkillError(), '');
            else cb(null, EMPTY_CATALOG_JSON);
          },
        }),
      );

      // A SIGTERM then a real empty-SIGKILL arm the cooldown with streak 1.
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      mode = 'sigkill';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(resolveSessionScanner(bin)).toBeDefined();

      // A healthy spawn-only probe clears the cooldown but must NOT reset the
      // streak; the next real empty-SIGKILL is streak 2 and retires.
      vi.advanceTimersByTime(60_001);
      mode = 'ok';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      mode = 'sigkill';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(resolveSessionScanner(bin)).toBeUndefined();
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('restores a real request-path scan after a bounded run of probe budget-kills instead of parking a slow-to-start helper (R2-5)', async () => {
    const dir = fs.mkdtempSync(
      path.join(tmpdir(), 'qwen-scan-budget-endgame-'),
    );
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T09:40:00.000Z'));
    try {
      let mode: 'sigterm' | 'ok' = 'sigterm';
      let realScans = 0;
      let probeCalls = 0;
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (_args, _opts, cb) => {
            probeCalls += 1;
            return {
              unref: () => {},
              stdout: { unref: () => {} },
              stderr: { unref: () => {} },
              kill: () => cb(makeSigtermError(), ''),
              on: () => {},
            };
          },
          scan: (_args, _opts, cb) => {
            realScans += 1;
            if (mode === 'sigterm') cb(makeSigtermError(), '');
            else cb(null, EMPTY_CATALOG_JSON);
          },
        }),
      );

      // Arm the cooldown with two real transient failures.
      await armCooldown(dir, bin);
      mode = 'ok';

      // Three recovery cycles whose probe is budget-killed each time; each
      // budget-kill arms the flat base 60s (not doubled) so the run completes
      // inside ~189s.
      for (let i = 0; i < 3; i++) {
        vi.advanceTimersByTime(60_001);
        expect(
          await scanCatalogWithRust(dir, { binaryPath: bin }),
        ).toBeUndefined();
        expect(probeCalls).toBe(i + 1);
        vi.advanceTimersByTime(3_000);
      }

      // After the bounded run of budget-kills the cooldown is restored, so the
      // next request performs a real (successful) scan rather than another probe.
      const realBefore = realScans;
      expect(await scanCatalogWithRust(dir, { binaryPath: bin })).toEqual({
        truncated: false,
        entries: [],
      });
      expect(realScans).toBe(realBefore + 1);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('arms a flat base cooldown on probe budget-kills so an EDR helper with slow startup and empty SIGKILL still retires inside the 5min window (R5-1)', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-edr-budget-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T09:45:00.000Z'));
    try {
      let probeMode: 'ok' | 'budget-kill' = 'ok';
      let scanMode: 'sigterm' | 'sigkill' = 'sigterm';
      let probeCalls = 0;
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (_args, _opts, cb) => {
            probeCalls += 1;
            if (probeMode === 'ok') {
              cb(null, 'sha');
              return undefined;
            }
            return {
              unref: () => {},
              stdout: { unref: () => {} },
              stderr: { unref: () => {} },
              kill: () => cb(makeSigtermError(), ''),
              on: () => {},
            };
          },
          scan: (_args, _opts, cb) =>
            scanMode === 'sigterm'
              ? cb(makeSigtermError(), '')
              : cb(makeEmptySigkillError(), ''),
        }),
      );

      // Arm cooldown from two SIGTERM failures, let a healthy probe clear it,
      // then deliver real empty-SIGKILL #1 (streak 1, flat 60s arm).
      await armCooldown(dir, bin);
      vi.advanceTimersByTime(60_001);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      scanMode = 'sigkill';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(resolveSessionScanner(bin)).toBeDefined();

      // Now EDR makes every startup exceed the 3s probe budget. Three budget-
      // kills must arm the flat base 60s each (60+3 + 60+3 + 60+3 = 189s), not
      // 60+120+240+9 = 429s which would push kill #2 outside the 300s window.
      probeMode = 'budget-kill';
      const probesBefore = probeCalls;
      for (let i = 0; i < 3; i++) {
        vi.advanceTimersByTime(59_999);
        expect(
          await scanCatalogWithRust(dir, { binaryPath: bin }),
        ).toBeUndefined();
        expect(probeCalls).toBe(probesBefore + i);
        vi.advanceTimersByTime(1);
        expect(
          await scanCatalogWithRust(dir, { binaryPath: bin }),
        ).toBeUndefined();
        expect(probeCalls).toBe(probesBefore + i + 1);
        vi.advanceTimersByTime(3_000);
      }

      // Real empty-SIGKILL #2 lands at ~189s (< 300s window) -> retire.
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(resolveSessionScanner(bin)).toBeUndefined();
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retains exponential credit across probe budget-kills and resumes doubling on the next non-SIGKILL recovery failure (R5-1 credit)', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-budget-credit-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T09:47:00.000Z'));
    try {
      let probeMode: 'sigterm' | 'budget-kill' = 'sigterm';
      let probeCalls = 0;
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (_args, _opts, cb) => {
            probeCalls += 1;
            if (probeMode === 'sigterm') {
              cb(makeSigtermError(), '');
              return undefined;
            }
            return {
              unref: () => {},
              stdout: { unref: () => {} },
              stderr: { unref: () => {} },
              kill: () => cb(makeSigtermError(), ''),
              on: () => {},
            };
          },
          scan: (_args, _opts, cb) => cb(makeSigtermError(), ''),
        }),
      );

      // Grow credit to 480s via non-budget SIGTERM probes.
      await growBackoffTo480s(dir, bin);
      expect(probeCalls).toBe(3);

      // Three budget-kills arm flat 60s without truncating the 480s credit, then
      // restore a real scan.
      probeMode = 'budget-kill';
      vi.advanceTimersByTime(480_001);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      vi.advanceTimersByTime(3_000);
      for (let i = 0; i < 2; i++) {
        vi.advanceTimersByTime(60_001);
        expect(
          await scanCatalogWithRust(dir, { binaryPath: bin }),
        ).toBeUndefined();
        vi.advanceTimersByTime(3_000);
      }

      // The restored real scan fails with SIGTERM: doubles retained 480s to the
      // 600s cap (not 120s which a truncated credit would arm).
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      const probesBefore = probeCalls;
      vi.advanceTimersByTime(599_999);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(probesBefore);
      vi.advanceTimersByTime(1);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(probesBefore + 1);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not evict a recovery-pending key at the capacity bound, preserving its credit and single-flight (R2-9)', async () => {
    const rootDir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-evict-'));
    const bin = path.join(rootDir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T09:50:00.000Z'));
    try {
      const victimDir = path.join(rootDir, 'victim');
      fs.mkdirSync(victimDir);
      let mode: 'sigterm' | 'ok' = 'sigterm';
      const pending: ScanExecCb[] = [];
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (_args, _opts, cb) => cb(null, 'sha'),
          scan: (_args, _opts, cb) => {
            if (mode === 'sigterm') cb(makeSigtermError(), '');
            else pending.push(cb);
          },
        }),
      );

      // The victim becomes recovery-pending: arm a cooldown, let a healthy probe
      // clear it (consecutiveFailures >= threshold, cooldownUntil 0, credit kept).
      await armCooldown(victimDir, bin);
      vi.advanceTimersByTime(60_001);
      mode = 'ok';
      expect(
        await scanCatalogWithRust(victimDir, { binaryPath: bin }),
      ).toBeUndefined();

      // Fill the rest of the map with below-threshold failure-count-only entries
      // (one failure each), reaching the 256-entry bound.
      mode = 'sigterm';
      for (let i = 0; i < 255; i++) {
        const d = path.join(rootDir, `fill-${i}`);
        fs.mkdirSync(d);
        expect(
          await scanCatalogWithRust(d, { binaryPath: bin }),
        ).toBeUndefined();
      }

      // Inserting one more key must evict a below-threshold filler, NOT the
      // recovery-pending victim (which carries credit + single-flight).
      const newDir = path.join(rootDir, 'new');
      fs.mkdirSync(newDir);
      expect(
        await scanCatalogWithRust(newDir, { binaryPath: bin }),
      ).toBeUndefined();

      // The victim's recovery-pending state survived: a concurrent burst is
      // single-flighted (exactly one helper spawn), not an N-way stampede.
      mode = 'ok';
      const before = pending.length;
      const burst = Array.from({ length: 5 }, () =>
        scanCatalogWithRust(victimDir, { binaryPath: bin }),
      );
      expect(pending.length - before).toBe(1);
      pending[pending.length - 1](null, EMPTY_CATALOG_JSON);
      const results = await Promise.all(burst);
      expect(results.filter((r) => r !== undefined)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('evicts an expired-but-armed key before an earlier active armed key when no below-threshold entry exists (deferred R5)', async () => {
    const rootDir = fs.mkdtempSync(
      path.join(tmpdir(), 'qwen-scan-evict-pass2-'),
    );
    const bin = path.join(rootDir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T09:55:00.000Z'));
    try {
      const activeDir = path.join(rootDir, 'active');
      const expiredDir = path.join(rootDir, 'expired');
      fs.mkdirSync(activeDir);
      fs.mkdirSync(expiredDir);
      const spawns: string[] = [];
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (_args, _opts, cb) => {
            spawns.push('probe');
            cb(makeSigtermError(), '');
          },
          scan: (args, _opts, cb) => {
            spawns.push(`scan:${path.basename(args[1] ?? '')}`);
            cb(makeSigtermError(), '');
          },
        }),
      );

      // Slot 0: activeDir armed, then re-armed to 120s so it stays active at
      // T+60_001ms while keeping its slot-0 position in the Map.
      await armCooldown(activeDir, bin);
      // Slot 1: expiredDir armed at 60s; after advancing 60_001ms it is
      // expired-but-armed (cooldownUntil <= now).
      await armCooldown(expiredDir, bin);
      vi.advanceTimersByTime(60_001);
      // Re-arm activeDir (now 120s active) via one failed probe; expiredDir stays
      // expired-but-armed.
      expect(
        await scanCatalogWithRust(activeDir, { binaryPath: bin }),
      ).toBeUndefined();

      // Slots 2..255: 254 active armed entries (no below-threshold entry exists).
      for (let i = 0; i < 254; i++) {
        const d = path.join(rootDir, `armed-${i}`);
        fs.mkdirSync(d);
        await armCooldown(d, bin);
      }

      // Inserting slot 257 must evict slot 1 (expired-but-armed) in pass 2
      // instead of falling through to FIFO pass 3 and evicting slot 0 (active).
      const newDir = path.join(rootDir, 'new');
      fs.mkdirSync(newDir);
      expect(
        await scanCatalogWithRust(newDir, { binaryPath: bin }),
      ).toBeUndefined();

      // activeDir survived: still cooling with zero spawns.
      const beforeActive = spawns.length;
      expect(
        await scanCatalogWithRust(activeDir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(spawns.slice(beforeActive)).toEqual([]);

      // expiredDir was evicted: its next request runs a real scan, not a probe.
      const beforeExpired = spawns.length;
      expect(
        await scanCatalogWithRust(expiredDir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(spawns.slice(beforeExpired)).toEqual(['scan:expired']);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('releases the recovery-scan request token when the caller aborts mid-scan (R3-2)', async () => {
    const dir = fs.mkdtempSync(
      path.join(tmpdir(), 'qwen-scan-abort-recovery-'),
    );
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T10:00:00.000Z'));
    try {
      const pending: ScanExecCb[] = [];
      let probeCalls = 0;
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (_args, _opts, cb) => {
            probeCalls += 1;
            cb(null, 'sha');
          },
          scan: (_args, _opts, cb) => {
            pending.push(cb);
          },
        }),
      );

      // Arm a cooldown with two transient failures, then a healthy probe clears
      // it so the next request is a single-flight recovery scan.
      const a = scanCatalogWithRust(dir, { binaryPath: bin });
      const b = scanCatalogWithRust(dir, { binaryPath: bin });
      pending[0](makeSigtermError(), '');
      pending[1](makeSigtermError(), '');
      await a;
      await b;
      vi.advanceTimersByTime(60_001);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(1);

      // Start the recovery scan and abort it mid-flight; the rejection carries
      // the caller's reason and the request token is released.
      const ac = new AbortController();
      const reason = new Error('caller abort');
      const recovery = scanCatalogWithRust(dir, {
        binaryPath: bin,
        signal: ac.signal,
      });
      expect(pending.length).toBe(3);
      ac.abort(reason);
      pending[2](null, EMPTY_CATALOG_JSON);
      await expect(recovery).rejects.toBe(reason);

      // The slot is free: the next request spawns the helper again rather than
      // short-circuiting forever on a latched token.
      const next = scanCatalogWithRust(dir, { binaryPath: bin });
      expect(pending.length).toBe(4);
      pending[3](null, EMPTY_CATALOG_JSON);
      expect(await next).toEqual({ truncated: false, entries: [] });
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not let a concurrent cold-key failure burst walk the backoff ladder to the cap (R3-3)', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-cold-burst-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T10:10:00.000Z'));
    try {
      let probeCalls = 0;
      const pending: ScanExecCb[] = [];
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (_args, _opts, cb) => {
            probeCalls += 1;
            cb(null, 'sha');
          },
          scan: (_args, _opts, cb) => {
            pending.push(cb);
          },
        }),
      );

      // Six truly-concurrent calls on a cold key all spawn before any completes,
      // then all fail. The exponent advances once per recovery cycle, not per
      // completion, so the burst arms the base 60s cooldown rather than walking
      // 60->120->240->480->600s.
      const burst = Array.from({ length: 6 }, () =>
        scanCatalogWithRust(dir, { binaryPath: bin }),
      );
      expect(pending.length).toBe(6);
      for (const cb of pending) cb(makeSigtermError(), '');
      const results = await Promise.all(burst);
      expect(results.every((r) => r === undefined)).toBe(true);

      // At +60_001ms the cooldown has expired and a request launches a probe.
      // A ladder-walked 600s cooldown would still be cooling here (no probe).
      vi.advanceTimersByTime(60_001);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(1);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not let an empty-SIGKILL truncate the retained exponential credit (R3-1)', async () => {
    const dir = fs.mkdtempSync(
      path.join(tmpdir(), 'qwen-scan-sigkill-credit-'),
    );
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T10:20:00.000Z'));
    try {
      let mode: 'sigterm' | 'sigkill' | 'ok' = 'sigterm';
      let probeCalls = 0;
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (_args, _opts, cb) => {
            probeCalls += 1;
            if (mode === 'sigterm') cb(makeSigtermError(), '');
            else cb(null, 'sha');
          },
          scan: (_args, _opts, cb) => {
            if (mode === 'sigterm') cb(makeSigtermError(), '');
            else if (mode === 'sigkill') cb(makeEmptySigkillError(), '');
            else cb(null, EMPTY_CATALOG_JSON);
          },
        }),
      );

      // Grow the credit to 480s via failed probes, then a healthy probe retains it.
      await growBackoffTo480s(dir, bin);
      vi.advanceTimersByTime(480_001);
      mode = 'ok';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();

      // One empty-SIGKILL recovery failure arms the flat 60s but must retain the
      // 480s credit (not truncate it to 60s).
      mode = 'sigkill';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      vi.advanceTimersByTime(60_001);
      mode = 'ok';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();

      // The next non-SIGKILL recovery failure resumes from the retained credit:
      // min(480*2, 600) = 600s, not 120s (which a truncated 60s credit would give).
      mode = 'sigterm';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      const probesBefore = probeCalls;
      vi.advanceTimersByTime(599_999);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(probesBefore);
      vi.advanceTimersByTime(1);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(probesBefore + 1);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not advance the exponential credit on a request-path empty-SIGKILL (R3-1 acceptance)', async () => {
    const dir = fs.mkdtempSync(
      path.join(tmpdir(), 'qwen-scan-req-sigkill-credit-'),
    );
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T10:30:00.000Z'));
    try {
      let mode: 'sigterm' | 'sigkill' | 'ok' = 'sigterm';
      let probeCalls = 0;
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (_args, _opts, cb) => {
            probeCalls += 1;
            cb(null, 'sha');
          },
          scan: (_args, _opts, cb) => {
            if (mode === 'sigterm') cb(makeSigtermError(), '');
            else if (mode === 'sigkill') cb(makeEmptySigkillError(), '');
            else cb(null, EMPTY_CATALOG_JSON);
          },
        }),
      );

      // Credit 60s (two SIGTERM failures), then a healthy probe clears the cooldown.
      await armCooldown(dir, bin);
      vi.advanceTimersByTime(60_001);
      mode = 'ok';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();

      // One empty-SIGKILL recovery failure retains the 60s credit (does not double
      // it to 120s) and arms the flat base 60s.
      mode = 'sigkill';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      vi.advanceTimersByTime(60_001);
      mode = 'ok';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();

      // The next SIGTERM recovery failure doubles the retained 60s to 120s — not
      // 240s (which a SIGKILL that wrongly doubled the credit to 120s would give).
      mode = 'sigterm';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      const probesBefore = probeCalls;
      vi.advanceTimersByTime(120_001);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(probesBefore + 1);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retains the exponential credit across an empty-SIGKILL probe (probe-path mirror of R3-1)', async () => {
    const dir = fs.mkdtempSync(
      path.join(tmpdir(), 'qwen-scan-probe-sigkill-credit-'),
    );
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T10:40:00.000Z'));
    try {
      let mode: 'sigterm' | 'sigkill' = 'sigterm';
      let probeCalls = 0;
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (_args, _opts, cb) => {
            probeCalls += 1;
            if (mode === 'sigterm') cb(makeSigtermError(), '');
            else cb(makeEmptySigkillError(), '');
          },
          scan: (_args, _opts, cb) => cb(makeSigtermError(), ''),
        }),
      );

      // Arm cooldown, then grow the credit to 480s via three failed probes.
      await growBackoffTo480s(dir, bin);
      expect(probeCalls).toBe(3);

      // An empty-SIGKILL probe retains the 480s credit (not truncate to 60s) and
      // arms the flat base 60s.
      vi.advanceTimersByTime(480_001);
      mode = 'sigkill';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(4);

      // The next SIGTERM probe doubles the retained 480s to the 600s cap. A
      // truncated 60s credit would double to only 120s.
      vi.advanceTimersByTime(60_001);
      mode = 'sigterm';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(5);
      const probesBefore = probeCalls;
      vi.advanceTimersByTime(120_001);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(probesBefore);
      vi.advanceTimersByTime(479_999);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(probesBefore + 1);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('unrefs the probe budget timer so it does not hold the event loop (deferred R4)', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-budget-unref-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T10:50:00.000Z'));
    const fakedSetTimeout = globalThis.setTimeout;
    let budgetUnrefCalls = 0;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms: number,
    ) => {
      const timer = fakedSetTimeout(fn, ms);
      if (ms === 3_000) {
        const origUnref =
          typeof timer.unref === 'function'
            ? timer.unref.bind(timer)
            : undefined;
        timer.unref = () => {
          budgetUnrefCalls += 1;
          return origUnref ? origUnref() : timer;
        };
      }
      return timer;
    }) as unknown as typeof globalThis.setTimeout);
    try {
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: () => ({
            unref: () => {},
            stdout: { unref: () => {} },
            stderr: { unref: () => {} },
            kill: () => {},
            on: () => {},
          }),
          scan: (_args, _opts, cb) => cb(makeSigtermError(), ''),
        }),
      );

      await armCooldown(dir, bin);
      vi.advanceTimersByTime(60_001);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(budgetUnrefCalls).toBe(1);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('settles a budget-killed probe that ignores SIGTERM and never calls back, escalating to SIGKILL without latching the key', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-stuck-probe-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T11:00:00.000Z'));
    try {
      let probeCalls = 0;
      const killSignals: string[] = [];
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          // A helper that traps SIGTERM / sits in uninterruptible I/O: it never
          // invokes the execFile callback, so only the budget timer can settle it.
          probe: () => {
            probeCalls += 1;
            return {
              unref: () => {},
              stdout: { unref: () => {} },
              stderr: { unref: () => {} },
              kill: (signal: string) => {
                killSignals.push(signal);
              },
              on: () => {},
            };
          },
          scan: (_args, _opts, cb) => cb(makeSigtermError(), ''),
        }),
      );

      await armCooldown(dir, bin);
      vi.advanceTimersByTime(60_001);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(1);

      // Budget expiry sends SIGTERM, then escalates to SIGKILL after the grace
      // window (matching the real-scan paths).
      vi.advanceTimersByTime(2_999);
      expect(killSignals).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(killSignals).toEqual(['SIGTERM']);
      vi.advanceTimersByTime(200);
      expect(killSignals).toEqual(['SIGTERM', 'SIGKILL']);

      // The owner was released at budget expiry even though the callback never
      // fired: once the re-armed cooldown expires the key probes again instead of
      // short-circuiting forever on a latched 'probe in flight'.
      vi.advanceTimersByTime(60_001);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(2);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('holds the 256-entry bound even when every entry is owned by an in-flight probe', async () => {
    const rootDir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-all-owned-'));
    const bin = path.join(rootDir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T11:10:00.000Z'));
    try {
      const scanSpawns: string[] = [];
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          // Probes never settle, so every key keeps its owner token claimed.
          probe: () => ({
            unref: () => {},
            stdout: { unref: () => {} },
            stderr: { unref: () => {} },
            kill: () => {},
            on: () => {},
          }),
          scan: (args, _opts, cb) => {
            scanSpawns.push(path.basename(args[1] ?? ''));
            cb(makeSigtermError(), '');
          },
        }),
      );

      // 256 keys, each armed then probed: all 256 entries end up owned.
      const dirs: string[] = [];
      for (let i = 0; i < 256; i++) {
        const d = path.join(rootDir, `owned-${i}`);
        fs.mkdirSync(d);
        dirs.push(d);
        await armCooldown(d, bin);
      }
      vi.advanceTimersByTime(60_001);
      for (const d of dirs) {
        expect(
          await scanCatalogWithRust(d, { binaryPath: bin }),
        ).toBeUndefined();
      }

      // Inserting one more key must still hold the bound by evicting the oldest
      // owned entry (its token is invalidated; a late completion is ignored).
      const newDir = path.join(rootDir, 'new');
      fs.mkdirSync(newDir);
      expect(
        await scanCatalogWithRust(newDir, { binaryPath: bin }),
      ).toBeUndefined();

      // The oldest key lost its state: its next request runs a real scan.
      const beforeOldest = scanSpawns.length;
      expect(
        await scanCatalogWithRust(dirs[0], { binaryPath: bin }),
      ).toBeUndefined();
      expect(scanSpawns.slice(beforeOldest)).toEqual(['owned-0']);

      // A later key is still owned and short-circuits with no helper spawn.
      const beforeLater = scanSpawns.length;
      expect(
        await scanCatalogWithRust(dirs[255], { binaryPath: bin }),
      ).toBeUndefined();
      expect(scanSpawns.slice(beforeLater)).toEqual([]);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('logs the interval it actually armed on the request-path empty-SIGKILL arm', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-arm-log-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T11:20:00.000Z'));
    try {
      let mode: 'sigterm' | 'sigkill' | 'ok' = 'sigterm';
      let probeCalls = 0;
      setSessionScannerExecFileForTesting(
        makeScanExecFile({
          probe: (_args, _opts, cb) => {
            probeCalls += 1;
            cb(null, 'sha');
          },
          scan: (_args, _opts, cb) => {
            if (mode === 'sigterm') cb(makeSigtermError(), '');
            else if (mode === 'sigkill') cb(makeEmptySigkillError(), '');
            else cb(null, EMPTY_CATALOG_JSON);
          },
        }),
      );

      await armCooldown(dir, bin);
      vi.advanceTimersByTime(60_001);
      mode = 'ok';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();

      scannerLoggerMocks.debug.mockClear();
      mode = 'sigkill';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      const armedLine = scannerLoggerMocks.debug.mock.calls
        .map((c) => String(c[0] ?? ''))
        .find((l) => l.includes('session-scan cooldown armed for'));
      expect(armedLine).toBeDefined();
      const loggedMs = Number(/armed for (\d+)ms/.exec(armedLine ?? '')?.[1]);
      expect(Number.isFinite(loggedMs)).toBe(true);

      // The logged duration must be the interval actually armed: still cooling
      // 1ms before it, expired exactly at it.
      vi.advanceTimersByTime(loggedMs - 1);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(1);
      vi.advanceTimersByTime(1);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(probeCalls).toBe(2);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cools down on repeated ENOBUFS/maxBuffer failures while SessionService falls back seamlessly to JS', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-enobufs-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const service = new SessionService(dir, {
      runtimeBaseDir: path.join(dir, '.qwen'),
    });
    const sessionId = '44444444-4444-4444-8444-444444444401';
    const transcript = service.getSessionTranscriptPath(sessionId);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(
      transcript,
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-07T06:00:00.000Z',
        type: 'user',
        cwd: dir,
        message: { role: 'user', parts: [{ text: 'ENOBUFS fallback check' }] },
      }) + '\n',
    );

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', bin);
    vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', '0');

    let calls = 0;
    const errorCodes = ['ENOBUFS', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'];
    const fakeExecFile = ((
      _file: string,
      _args: readonly string[],
      _opts: unknown,
      cb: (error: Error | null, stdout: string) => void,
    ) => {
      const code = errorCodes[calls] ?? 'ENOBUFS';
      calls += 1;
      const err = Object.assign(new Error(`stdout overflow: ${code}`), {
        code,
      });
      cb(err, '');
      return undefined as never;
    }) as unknown as SessionScannerExecFile;

    setSessionScannerExecFileForTesting(fakeExecFile);
    try {
      const first = await service.listSessions({ forCatalog: true });
      const second = await service.listSessions({ forCatalog: true });
      const third = await service.listSessions({ forCatalog: true });

      expect(calls).toBe(2);
      for (const res of [first, second, third]) {
        expect(res.items).toHaveLength(1);
        expect(res.items[0]).toMatchObject({
          sessionId,
          prompt: 'ENOBUFS fallback check',
        });
      }
    } finally {
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not arm transient cooldown on caller-initiated AbortSignal cancellations', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-abort-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    let calls = 0;
    const fakeExecFile = ((
      _file: string,
      _args: readonly string[],
      opts: { signal?: AbortSignal },
      cb: (error: Error | null, stdout: string) => void,
    ) => {
      calls += 1;
      if (opts?.signal) {
        const onAbort = () => {
          const err = Object.assign(new Error('aborted'), {
            killed: true,
            signal: 'SIGTERM',
            code: 'ABORT_ERR',
          });
          cb(err, '');
        };
        opts.signal.addEventListener('abort', onAbort, { once: true });
      } else {
        cb(null, JSON.stringify({ version: 1, truncated: false, entries: [] }));
      }
      return undefined as never;
    }) as unknown as SessionScannerExecFile;

    setSessionScannerExecFileForTesting(fakeExecFile);
    try {
      for (let i = 0; i < 3; i++) {
        const ac = new AbortController();
        const reason = new Error(`cancel-${i}`);
        const p = scanCatalogWithRust(dir, {
          binaryPath: bin,
          signal: ac.signal,
        });
        ac.abort(reason);
        await expect(p).rejects.toBe(reason);
      }
      expect(calls).toBe(3);
      // Next un-aborted call must still run the helper (no cooldown armed).
      expect(await scanCatalogWithRust(dir, { binaryPath: bin })).toEqual({
        truncated: false,
        entries: [],
      });
      expect(calls).toBe(4);
    } finally {
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isolates transient cooldown by (binary, subcommand, targetDir) and keeps permanent-error prefix cleanup exact (R1-1, R2-2)', async () => {
    const rootDir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-iso-'));
    const dirA = path.join(rootDir, 'chats-a');
    const dirB = path.join(rootDir, 'chats-b');
    fs.mkdirSync(dirA);
    fs.mkdirSync(dirB);
    // binA is a literal path prefix of binB so permanent-error cleanup on binA
    // also verifies the NUL separator prevents deleting binB's cooldown.
    const binA = path.join(rootDir, 'qwen-session-scan');
    const binB = path.join(rootDir, 'qwen-session-scan-b');
    fs.writeFileSync(binA, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(binB, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T07:00:00.000Z'));
    try {
      const okCatalog = JSON.stringify({
        version: 1,
        truncated: false,
        entries: [],
      });
      const okProjectIds = JSON.stringify({ version: 1, entries: [] });
      const spawnsByTarget: string[] = [];
      let failBinB = false;
      let permanentFailBinA = false;
      const realBinA = fs.realpathSync(binA);
      const realBinB = fs.realpathSync(binB);

      const fakeExecFile = ((
        file: string,
        args: readonly string[],
        _opts: unknown,
        cb: (error: Error | null, stdout: string) => void,
      ) => {
        const sub = args[0] ?? '';
        const target = args[1] ?? '';
        spawnsByTarget.push(
          `${path.basename(file)}:${sub}:${path.basename(target)}`,
        );
        if (file === realBinA && permanentFailBinA) {
          cb(Object.assign(new Error('not found'), { code: 127 }), '');
          return undefined as never;
        }
        if (
          sub === 'scan-catalog' &&
          target === dirA &&
          (file === realBinA || (file === realBinB && failBinB))
        ) {
          cb(
            Object.assign(new Error('timeout'), {
              killed: true,
              signal: 'SIGTERM',
              code: null,
            }),
            '',
          );
          return undefined as never;
        }
        cb(null, sub === 'scan-project-ids' ? okProjectIds : okCatalog);
        return undefined as never;
      }) as unknown as SessionScannerExecFile;

      setSessionScannerExecFileForTesting(fakeExecFile);

      // 1st failure on (binA, scan-catalog, dirA), then sibling successes on
      // dirB & scan-project-ids: neither may reset dirA's streak.
      expect(
        await scanCatalogWithRust(dirA, { binaryPath: binA }),
      ).toBeUndefined();
      expect(await scanCatalogWithRust(dirB, { binaryPath: binA })).toEqual({
        truncated: false,
        entries: [],
      });
      expect(await scanProjectIdsWithRust(dirA, { binaryPath: binA })).toEqual(
        [],
      );

      // 2nd failure on (binA, scan-catalog, dirA) arms cooldown for binA/dirA.
      expect(
        await scanCatalogWithRust(dirA, { binaryPath: binA }),
      ).toBeUndefined();

      // Sibling directory (dirB), sibling subcommand (scan-project-ids), AND a
      // sibling helper binary (binB) on the exact same dirA must still spawn
      // and succeed without erasing binA's cooldown (R2-2).
      expect(await scanCatalogWithRust(dirB, { binaryPath: binA })).toEqual({
        truncated: false,
        entries: [],
      });
      expect(await scanProjectIdsWithRust(dirA, { binaryPath: binA })).toEqual(
        [],
      );
      const beforeBinB = spawnsByTarget.length;
      expect(await scanCatalogWithRust(dirA, { binaryPath: binB })).toEqual({
        truncated: false,
        entries: [],
      });
      expect(spawnsByTarget.slice(beforeBinB)).toEqual([
        'qwen-session-scan-b:scan-catalog:chats-a',
      ]);

      const spawnsBeforeCooldownHit = spawnsByTarget.length;
      expect(
        await scanCatalogWithRust(dirA, { binaryPath: binA }),
      ).toBeUndefined();
      expect(spawnsByTarget).toHaveLength(spawnsBeforeCooldownHit);

      // Arm cooldown on (binB, scan-catalog, dirA), then hit a permanent exit
      // 127 on binA (whose path is a prefix of binB): binA's prefix cleanup
      // must NOT delete binB's armed cooldown.
      failBinB = true;
      expect(
        await scanCatalogWithRust(dirA, { binaryPath: binB }),
      ).toBeUndefined();
      expect(
        await scanCatalogWithRust(dirA, { binaryPath: binB }),
      ).toBeUndefined();
      permanentFailBinA = true;
      expect(
        await scanCatalogWithRust(dirB, { binaryPath: binA }),
      ).toBeUndefined();

      const beforeBinBCheck = spawnsByTarget.length;
      expect(
        await scanCatalogWithRust(dirA, { binaryPath: binB }),
      ).toBeUndefined();
      expect(spawnsByTarget).toHaveLength(beforeBinBCheck);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('prevents stale in-flight completions from erasing a newly-armed cooldown or clobbering a live probe', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-interleave-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T07:10:00.000Z'));
    try {
      const okStdout = JSON.stringify({
        version: 1,
        truncated: false,
        entries: [],
      });
      const pending: Array<(error: Error | null, stdout: string) => void> = [];

      const fakeExecFile = ((
        _file: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (error: Error | null, stdout: string) => void,
      ) => {
        pending.push(cb);
        return undefined as never;
      }) as unknown as SessionScannerExecFile;

      setSessionScannerExecFileForTesting(fakeExecFile);

      // Case A: Call 1 starts before cooldown; Calls 2 & 3 fail transiently and
      // arm cooldown; then stale Call 1 completes successfully -> cooldown must stay armed.
      const staleOk = scanCatalogWithRust(dir, { binaryPath: bin });
      const fail1 = scanCatalogWithRust(dir, { binaryPath: bin });
      const fail2 = scanCatalogWithRust(dir, { binaryPath: bin });
      const staleFail = scanCatalogWithRust(dir, { binaryPath: bin });
      expect(pending).toHaveLength(4);

      const sigtermErr = () =>
        Object.assign(new Error('timeout'), {
          killed: true,
          signal: 'SIGTERM',
          code: null,
        });
      pending[1](sigtermErr(), '');
      pending[2](sigtermErr(), '');
      expect(await fail1).toBeUndefined();
      expect(await fail2).toBeUndefined();

      // Stale Call 1 now succeeds — must NOT erase the newly-armed cooldown.
      pending[0](null, okStdout);
      expect(await staleOk).toEqual({ truncated: false, entries: [] });

      // Call during cooldown must still short-circuit without spawning.
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(pending).toHaveLength(4);

      // Case B: Cooldown expires. The next request still falls back immediately
      // (the helper is never re-run on the request path) and lazily launches a
      // single detached background probe (pending[4]). Stale Call 4 finishing
      // with a transient failure while that probe is in-flight must NOT clobber
      // the probe's probeOwner or allow a 2nd concurrent probe.
      vi.advanceTimersByTime(60_001);
      const fallback5 = scanCatalogWithRust(dir, { binaryPath: bin });
      expect(await fallback5).toBeUndefined();
      expect(pending).toHaveLength(5);

      pending[3](sigtermErr(), '');
      expect(await staleFail).toBeUndefined();

      // Another concurrent caller while the background probe is still active
      // must short-circuit without spawning a second probe.
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(pending).toHaveLength(5);

      // The background probe succeeds -> clears the probed key's cooldown
      // (backoff credit retained) so the next request runs a recovery scan.
      pending[4](null, okStdout);

      const afterRecovery = scanCatalogWithRust(dir, { binaryPath: bin });
      expect(pending).toHaveLength(6);
      pending[5](null, okStdout);
      expect(await afterRecovery).toEqual({ truncated: false, entries: [] });
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('releases the probe slot on synchronous execFile throw, re-arms on transient probe failure, and restores a real scan on unclassified probe exit', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-probe-edges-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T07:20:00.000Z'));
    try {
      const okStdout = JSON.stringify({
        version: 1,
        truncated: false,
        entries: [],
      });
      type Mode = 'sigterm' | 'sync-throw' | 'exit-1' | 'ok';
      let mode: Mode = 'sigterm';
      let calls = 0;
      const syncErr = new Error('sync-exec-throw');

      const fakeExecFile = ((
        _file: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (error: Error | null, stdout: string) => void,
      ) => {
        calls += 1;
        if (mode === 'sync-throw') {
          throw syncErr;
        }
        if (mode === 'sigterm') {
          cb(
            Object.assign(new Error('timeout'), {
              killed: true,
              signal: 'SIGTERM',
              code: null,
            }),
            '',
          );
        } else if (mode === 'exit-1') {
          cb(
            Object.assign(new Error('exit 1'), {
              killed: false,
              signal: null,
              code: 1,
            }),
            '',
          );
        } else {
          cb(null, okStdout);
        }
        return undefined as never;
      }) as unknown as SessionScannerExecFile;

      setSessionScannerExecFileForTesting(fakeExecFile);

      // Arm cooldown via 2 consecutive SIGTERM failures.
      scannerLoggerMocks.debug.mockClear();
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(calls).toBe(2);

      // R1-3: Cooldown expires; the request falls back immediately and the
      // detached background probe throws synchronously. The throw is caught
      // internally (the request never rejects) and releases probeOwner so the
      // very next request can launch another probe immediately.
      vi.advanceTimersByTime(60_001);
      mode = 'sync-throw';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(calls).toBe(3);

      // A transient probe failure (SIGTERM) re-arms cooldown with doubled
      // backoff (120s) so later requests fall back without spawning per request.
      mode = 'sigterm';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(calls).toBe(4);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(calls).toBe(4);

      // An unclassified non-zero probe exit (code 1, no signal) is not a valid
      // health signal: it restores one real scan on the request path (R1-3).
      vi.advanceTimersByTime(120_001);
      mode = 'exit-1';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(calls).toBe(5);
      // The next request runs the helper again (single-flight recovery scan).
      // exit 1 is non-transient, so the recovery scan re-arms the base cooldown
      // with credit retained rather than spawning once per request (R1-3).
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(calls).toBe(6);
      // A further request during that re-armed cooldown short-circuits.
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(calls).toBe(6);

      // Once the helper is healthy, a probe clears the cooldown and the next
      // recovery scan succeeds and clears the state.
      vi.advanceTimersByTime(60_001);
      mode = 'ok';
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(calls).toBe(7);
      expect(await scanCatalogWithRust(dir, { binaryPath: bin })).toEqual({
        truncated: false,
        entries: [],
      });
      expect(calls).toBe(8);

      // The armed, transient-re-armed, inconclusive-restore, and request-path
      // short-circuit transitions each emit a scoped debug log carrying the
      // subcommand and targetDir.
      const resolvedDir = path.resolve(dir);
      const debugLines = scannerLoggerMocks.debug.mock.calls.map((c) =>
        String(c[0] ?? ''),
      );
      expect(
        debugLines.some(
          (l) =>
            l.includes('cooldown armed') &&
            l.includes(`scan-catalog ${resolvedDir}`),
        ),
      ).toBe(true);
      expect(
        debugLines.some(
          (l) =>
            l.includes('cooldown re-armed') &&
            l.includes(`scan-catalog ${resolvedDir}`),
        ),
      ).toBe(true);
      expect(
        debugLines.some(
          (l) =>
            l.includes('health probe inconclusive') &&
            l.includes(`scan-catalog ${resolvedDir}`),
        ),
      ).toBe(true);
      expect(
        debugLines.some(
          (l) =>
            l.includes('cooldown short-circuit') &&
            l.includes(`scan-catalog ${resolvedDir}`),
        ),
      ).toBe(true);
      // The non-transient recovery re-arm keeps a record of why it armed, like
      // every other re-arm site.
      expect(
        debugLines.some(
          (l) =>
            l.includes('after a non-transient recovery failure') &&
            l.includes('cooldown re-armed for 60000ms') &&
            l.includes(`scan-catalog ${resolvedDir}`),
        ),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prefers evicting un-armed single-failure entries over armed cooldowns at the 256-entry bound and enforces the cap (R2-1)', async () => {
    const rootDir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-cap-'));
    const bin = path.join(rootDir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T07:30:00.000Z'));
    try {
      let spawns = 0;
      const fakeExecFile = ((
        _file: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (error: Error | null, stdout: string) => void,
      ) => {
        spawns += 1;
        cb(
          Object.assign(new Error('timeout'), {
            killed: true,
            signal: 'SIGTERM',
            code: null,
          }),
          '',
        );
        return undefined as never;
      }) as unknown as SessionScannerExecFile;

      setSessionScannerExecFileForTesting(fakeExecFile);

      // Part A (R2-1): Arm cooldown on dirA, then insert 255 un-armed 1-failure
      // directories plus 1 more to trigger eviction -> dirA's armed cooldown
      // must survive and continue short-circuiting with 0 spawns.
      const dirA = path.join(rootDir, 'armed-a');
      expect(
        await scanCatalogWithRust(dirA, { binaryPath: bin }),
      ).toBeUndefined();
      expect(
        await scanCatalogWithRust(dirA, { binaryPath: bin }),
      ).toBeUndefined();
      for (let i = 0; i < 256; i++) {
        expect(
          await scanCatalogWithRust(path.join(rootDir, `single-${i}`), {
            binaryPath: bin,
          }),
        ).toBeUndefined();
      }
      const spawnsBeforeDirACheck = spawns;
      expect(
        await scanCatalogWithRust(dirA, { binaryPath: bin }),
      ).toBeUndefined();
      expect(spawns).toBe(spawnsBeforeDirACheck);

      // Part B (256-entry cap): Reset and fill 256 directories with ARMED
      // cooldowns, then arm a 257th -> the oldest armed entry (armed-0) is
      // evicted to enforce the 256-entry bound, so armed-0 spawns again.
      resetSessionScannerCacheForTesting();
      setSessionScannerExecFileForTesting(fakeExecFile);
      spawns = 0;
      for (let i = 0; i < 257; i++) {
        const d = path.join(rootDir, `armed-${i}`);
        expect(
          await scanCatalogWithRust(d, { binaryPath: bin }),
        ).toBeUndefined();
        expect(
          await scanCatalogWithRust(d, { binaryPath: bin }),
        ).toBeUndefined();
      }
      const spawnsBeforeOldestCheck = spawns;
      expect(
        await scanCatalogWithRust(path.join(rootDir, 'armed-0'), {
          binaryPath: bin,
        }),
      ).toBeUndefined();
      expect(spawns).toBe(spawnsBeforeOldestCheck + 1);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('permanently retires a binary after consecutive empty-stdout SIGKILL exits, flips health unavailable, and keeps SessionService on JS past 60s', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-sigkill-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const service = new SessionService(dir, {
      runtimeBaseDir: path.join(dir, '.qwen'),
    });
    const sessionId = '55555555-5555-4555-8555-555555555501';
    const transcript = service.getSessionTranscriptPath(sessionId);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(
      transcript,
      JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-09T06:00:00.000Z',
        type: 'user',
        cwd: dir,
        message: { role: 'user', parts: [{ text: 'SIGKILL fallback check' }] },
      }) + '\n',
    );

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', bin);
    vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', '0');

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-09T06:00:00.000Z'));
    try {
      for (const killedFlag of [false, true]) {
        resetSessionScannerCacheForTesting();
        scannerLoggerMocks.warn.mockClear();

        let calls = 0;
        const fakeExecFile = ((
          _file: string,
          _args: readonly string[],
          _opts: unknown,
          cb: (error: Error | null, stdout: string) => void,
        ) => {
          calls += 1;
          const err = Object.assign(new Error('killed by SIGKILL'), {
            killed: killedFlag,
            signal: 'SIGKILL',
            code: null,
          });
          cb(err, '');
          return undefined as never;
        }) as unknown as SessionScannerExecFile;

        setSessionScannerExecFileForTesting(fakeExecFile);

        // 1st empty-stdout SIGKILL falls back to JS but does not retire yet.
        const first = await service.listSessions({ forCatalog: true });
        expect(calls).toBe(1);
        expect(first.items).toHaveLength(1);
        expect(first.items[0]).toMatchObject({
          sessionId,
          prompt: 'SIGKILL fallback check',
        });
        const firstHealth = inspectSessionScannerHealth();
        expect(firstHealth.available).toBe(true);
        expect(firstHealth.retired).toBeUndefined();
        expect(firstHealth.retiredReason).toBeUndefined();
        expect(resolveSessionScanner(bin)).toBeDefined();

        // 2nd consecutive empty-stdout SIGKILL retires the binary permanently.
        const second = await service.listSessions({ forCatalog: true });
        expect(calls).toBe(2);
        expect(second.items).toHaveLength(1);
        const retiredHealth = inspectSessionScannerHealth();
        expect(retiredHealth).toMatchObject({
          available: false,
          disabled: false,
          retired: true,
          retiredReason:
            '2 consecutive empty-stdout SIGKILL exits (scan-catalog)',
        });
        expect(retiredHealth.retiredReason).not.toContain(dir);
        expect(resolveSessionScanner(bin)).toBeUndefined();
        expect(
          scannerLoggerMocks.warn.mock.calls.some((c) =>
            String(c[0] ?? '').includes('2 consecutive empty-stdout SIGKILL'),
          ),
        ).toBe(true);

        // Subsequent calls immediately and well past the 60s cooldown window
        // (including scan-project-ids used by recovery) must never spawn again.
        const third = await service.listSessions({ forCatalog: true });
        expect(third.items).toHaveLength(1);
        vi.advanceTimersByTime(120_000);
        const fourth = await service.listSessions({ forCatalog: true });
        expect(fourth.items).toHaveLength(1);
        expect(
          await scanProjectIdsWithRust(path.dirname(transcript)),
        ).toBeUndefined();
        expect(calls).toBe(2);
      }
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retires per binary across workspaces/subcommands on consecutive empty-stdout SIGKILL without affecting sibling binaries', async () => {
    const rootDir = fs.mkdtempSync(
      path.join(tmpdir(), 'qwen-scan-sigkill-iso-'),
    );
    const dirA = path.join(rootDir, 'chats-a');
    const dirB = path.join(rootDir, 'chats-b');
    fs.mkdirSync(dirA);
    fs.mkdirSync(dirB);
    const binA = path.join(rootDir, 'qwen-session-scan');
    const binB = path.join(rootDir, 'qwen-session-scan-b');
    fs.writeFileSync(binA, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(binB, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-09T06:10:00.000Z'));
    try {
      const okCatalog = JSON.stringify({
        version: 1,
        truncated: false,
        entries: [],
      });
      const realBinA = fs.realpathSync(binA);
      const realBinB = fs.realpathSync(binB);
      let binACalls = 0;
      let binBCalls = 0;
      let binBMode: 'ok' | 'sigterm' | 'sigkill' = 'sigkill';

      const fakeExecFile = ((
        file: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (error: Error | null, stdout: string) => void,
      ) => {
        if (file === realBinA) {
          binACalls += 1;
          cb(
            Object.assign(new Error('killed'), {
              killed: false,
              signal: 'SIGKILL',
              code: null,
            }),
            '',
          );
          return undefined as never;
        }
        binBCalls += 1;
        if (file === realBinB && binBMode === 'sigkill') {
          cb(
            Object.assign(new Error('killed'), {
              killed: false,
              signal: 'SIGKILL',
              code: null,
            }),
            '',
          );
          return undefined as never;
        }
        if (file === realBinB && binBMode === 'sigterm') {
          cb(
            Object.assign(new Error('timeout'), {
              killed: true,
              signal: 'SIGTERM',
              code: null,
            }),
            '',
          );
          return undefined as never;
        }
        cb(null, okCatalog);
        return undefined as never;
      }) as unknown as SessionScannerExecFile;

      setSessionScannerExecFileForTesting(fakeExecFile);

      // Interleaved 1st SIGKILL on binA followed by 1st SIGKILL on binB must
      // NOT combine across binaries (each binary tracks its own streak).
      expect(
        await scanCatalogWithRust(dirA, { binaryPath: binA }),
      ).toBeUndefined();
      expect(
        await scanCatalogWithRust(dirB, { binaryPath: binB }),
      ).toBeUndefined();
      expect(resolveSessionScanner(binA)).toBeDefined();
      expect(resolveSessionScanner(binB)).toBeDefined();

      // A healthy run on binB must NOT reset binA's SIGKILL streak.
      binBMode = 'ok';
      expect(await scanCatalogWithRust(dirB, { binaryPath: binB })).toEqual({
        truncated: false,
        entries: [],
      });

      // Arm transient cooldown on binB so we also verify retiring binA (a
      // literal path prefix of binB) does not clear binB's cooldown.
      binBMode = 'sigterm';
      expect(
        await scanCatalogWithRust(dirA, { binaryPath: binB }),
      ).toBeUndefined();
      expect(
        await scanCatalogWithRust(dirA, { binaryPath: binB }),
      ).toBeUndefined();
      expect(binBCalls).toBe(4);

      // 2nd SIGKILL on binA (different subcommand & workspace) retires binA
      // permanently without affecting binB.
      expect(
        await scanProjectIdsWithRust(dirB, { binaryPath: binA }),
      ).toBeUndefined();
      expect(binACalls).toBe(2);
      expect(resolveSessionScanner(binA)).toBeUndefined();
      expect(resolveSessionScanner(binB)).toBeDefined();

      // binB's armed cooldown must survive retiring binA (even though binA is a
      // literal path prefix of binB): calling binB during cooldown short-circuits.
      expect(
        await scanCatalogWithRust(dirA, { binaryPath: binB }),
      ).toBeUndefined();
      expect(binBCalls).toBe(4);

      // binA never spawns again, even after 60s+.
      vi.advanceTimersByTime(120_000);
      expect(
        await scanCatalogWithRust(dirA, { binaryPath: binA }),
      ).toBeUndefined();
      expect(binACalls).toBe(2);

      // binB recovers via a background health probe once its cooldown expires:
      // the triggering request still falls back, and the next request uses binB.
      binBMode = 'ok';
      expect(
        await scanCatalogWithRust(dirA, { binaryPath: binB }),
      ).toBeUndefined();
      expect(binBCalls).toBe(5);
      expect(await scanCatalogWithRust(dirA, { binaryPath: binB })).toEqual({
        truncated: false,
        entries: [],
      });
      expect(binBCalls).toBe(6);
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('does not retire on non-consecutive SIGKILL, partial-stdout SIGKILL, SIGTERM timeouts, or caller AbortSignal', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-sigkill-neg-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-09T06:20:00.000Z'));
    try {
      const okCatalog = JSON.stringify({
        version: 1,
        truncated: false,
        entries: [],
      });
      type Outcome =
        | 'sigkill-empty'
        | 'sigkill-partial'
        | 'sigterm'
        | 'ok'
        | 'abort-sigkill';
      const queue: Outcome[] = [
        // 1) One-off SIGKILL followed by healthy run resets streak.
        'sigkill-empty',
        'ok',
        'sigkill-empty',
        'ok',
        // 2) SIGKILL interrupted by SIGTERM resets SIGKILL streak (arms cooldown,
        // not retirement). The post-cooldown background probe hits 1 SIGKILL
        // (flat base 60s re-arm, credit retained — a kill does not ride the
        // ladder), then a healthy probe clears it and the next request uses the
        // helper again.
        'sigkill-empty',
        'sigterm',
        'sigkill-empty',
        'ok',
        'ok',
        // 3) Partial-stdout SIGKILL interrupts an empty-stdout SIGKILL streak,
        // arms transient cooldown without retiring. The post-cooldown probe hits
        // 1 empty-stdout SIGKILL (flat base 60s re-arm, credit retained), then a
        // healthy probe recovers and the next request uses the helper again.
        'sigkill-empty',
        'sigkill-partial',
        'sigkill-empty',
        'ok',
        'ok',
      ];
      let calls = 0;

      const fakeExecFile = ((
        _file: string,
        _args: readonly string[],
        opts: { signal?: AbortSignal },
        cb: (error: Error | null, stdout: string) => void,
      ) => {
        calls += 1;
        const next = queue.shift() ?? 'ok';
        if (next === 'abort-sigkill' && opts?.signal) {
          opts.signal.addEventListener(
            'abort',
            () => {
              cb(
                Object.assign(new Error('aborted'), {
                  killed: true,
                  signal: 'SIGKILL',
                  code: 'ABORT_ERR',
                }),
                '',
              );
            },
            { once: true },
          );
          return undefined as never;
        }
        if (next === 'sigkill-empty') {
          cb(
            Object.assign(new Error('killed'), {
              killed: false,
              signal: 'SIGKILL',
              code: null,
            }),
            '',
          );
        } else if (next === 'sigkill-partial') {
          cb(
            Object.assign(new Error('killed mid-stream'), {
              killed: false,
              signal: 'SIGKILL',
              code: null,
            }),
            '{"version":1,"entries":[',
          );
        } else if (next === 'sigterm') {
          cb(
            Object.assign(new Error('timeout'), {
              killed: true,
              signal: 'SIGTERM',
              code: null,
            }),
            '',
          );
        } else {
          cb(null, okCatalog);
        }
        return undefined as never;
      }) as unknown as SessionScannerExecFile;

      setSessionScannerExecFileForTesting(fakeExecFile);

      // 1) SIGKILL -> ok -> SIGKILL -> ok: never retired.
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(await scanCatalogWithRust(dir, { binaryPath: bin })).toEqual({
        truncated: false,
        entries: [],
      });
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(await scanCatalogWithRust(dir, { binaryPath: bin })).toEqual({
        truncated: false,
        entries: [],
      });
      expect(resolveSessionScanner(bin)).toBeDefined();

      // 2) SIGKILL -> SIGTERM arms 60s cooldown without retiring; post-cooldown
      // single SIGKILL re-arms cooldown cleanly (releases probeOwner), then recovers.
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(resolveSessionScanner(bin)).toBeDefined();
      const callsDuringCooldown = calls;
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(calls).toBe(callsDuringCooldown);

      vi.advanceTimersByTime(60_001);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(resolveSessionScanner(bin)).toBeDefined();
      // Cooldown must be re-armed (flat base 60s) after the failed SIGKILL probe.
      const callsAfterProbe = calls;
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(calls).toBe(callsAfterProbe);

      // After the flat 60s cooldown expires (an empty SIGKILL does not ride the
      // ladder), a healthy background probe clears the cooldown and the next
      // request uses the helper again.
      vi.advanceTimersByTime(60_001);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(await scanCatalogWithRust(dir, { binaryPath: bin })).toEqual({
        truncated: false,
        entries: [],
      });

      // 3) Empty-stdout SIGKILL -> partial-stdout SIGKILL resets the streak and
      // arms 60s cooldown without retiring; the post-cooldown background probe
      // hits a single empty-stdout SIGKILL (still does not retire, flat base 60s
      // re-arm with credit retained), then a healthy probe recovers cleanly.
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(resolveSessionScanner(bin)).toBeDefined();
      const callsDuringPartialCooldown = calls;
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(calls).toBe(callsDuringPartialCooldown);
      vi.advanceTimersByTime(60_001);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(resolveSessionScanner(bin)).toBeDefined();
      // After the flat 60s cooldown expires, a healthy probe clears it and the
      // next request uses the helper again.
      vi.advanceTimersByTime(60_001);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(await scanCatalogWithRust(dir, { binaryPath: bin })).toEqual({
        truncated: false,
        entries: [],
      });

      // 4) Repeated caller AbortSignal cancellations carrying SIGKILL never retire.
      queue.push('abort-sigkill', 'abort-sigkill', 'ok');
      for (let i = 0; i < 2; i++) {
        const ac = new AbortController();
        const reason = new Error(`cancel-${i}`);
        const p = scanCatalogWithRust(dir, {
          binaryPath: bin,
          signal: ac.signal,
        });
        ac.abort(reason);
        await expect(p).rejects.toBe(reason);
      }
      expect(resolveSessionScanner(bin)).toBeDefined();
      expect(await scanCatalogWithRust(dir, { binaryPath: bin })).toEqual({
        truncated: false,
        entries: [],
      });
    } finally {
      vi.useRealTimers();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retires binary on consecutive empty-stdout SIGKILL in verifyTranscriptPrefixWithRust and forEachPrunedTranscriptLine, but not on internal timeout or partial stdout', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-sigkill-other-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const fakeSha = 'a'.repeat(64);

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', bin);

    try {
      // 1) verifyTranscriptPrefixWithRust: 1 SIGKILL + non-SIGKILL/ok resets,
      // caller AbortSignal never counts, and 2 consecutive empty SIGKILLs retire.
      let verifyCalls = 0;
      const verifyModes: Array<
        'sigkill' | 'sigkill-partial' | 'abort-sigkill' | 'ok'
      > = [
        'sigkill',
        'sigkill-partial',
        'sigkill',
        'abort-sigkill',
        'ok',
        'sigkill',
        'sigkill',
      ];
      setSessionScannerExecFileForTesting(((
        _file: string,
        _args: readonly string[],
        opts: { signal?: AbortSignal },
        cb: (error: Error | null, stdout: string) => void,
      ) => {
        verifyCalls += 1;
        const mode = verifyModes.shift() ?? 'sigkill';
        if (mode === 'abort-sigkill' && opts?.signal) {
          opts.signal.addEventListener(
            'abort',
            () => {
              cb(
                Object.assign(new Error('aborted'), {
                  killed: true,
                  signal: 'SIGKILL',
                  code: 'ABORT_ERR',
                }),
                '',
              );
            },
            { once: true },
          );
          return undefined as never;
        }
        if (mode === 'ok') {
          cb(null, JSON.stringify({ version: 1, matched: true }));
        } else if (mode === 'sigkill-partial') {
          cb(
            Object.assign(new Error('killed'), {
              killed: false,
              signal: 'SIGKILL',
              code: null,
            }),
            '{"version":1,',
          );
        } else {
          cb(
            Object.assign(new Error('killed'), {
              killed: false,
              signal: 'SIGKILL',
              code: null,
            }),
            '',
          );
        }
        return undefined as never;
      }) as unknown as SessionScannerExecFile);

      // SIGKILL -> partial-stdout SIGKILL -> SIGKILL: streak reset, still available.
      expect(
        await verifyTranscriptPrefixWithRust('/tmp/a.jsonl', {
          prefixSize: 64,
          expectedSha256: fakeSha,
        }),
      ).toBeUndefined();
      expect(
        await verifyTranscriptPrefixWithRust('/tmp/a.jsonl', {
          prefixSize: 64,
          expectedSha256: fakeSha,
        }),
      ).toBeUndefined();
      expect(
        await verifyTranscriptPrefixWithRust('/tmp/a.jsonl', {
          prefixSize: 64,
          expectedSha256: fakeSha,
        }),
      ).toBeUndefined();
      expect(resolveSessionScanner()).toBeDefined();

      // Caller AbortSignal carrying SIGKILL rejects and does not retire.
      const verifyAbort = new AbortController();
      const verifyAbortReason = new Error('verify-cancelled');
      const abortedVerify = verifyTranscriptPrefixWithRust('/tmp/a.jsonl', {
        prefixSize: 64,
        expectedSha256: fakeSha,
        signal: verifyAbort.signal,
      });
      verifyAbort.abort(verifyAbortReason);
      await expect(abortedVerify).rejects.toBe(verifyAbortReason);
      expect(resolveSessionScanner()).toBeDefined();

      // Healthy run clears streak; next 2 consecutive empty SIGKILLs retire.
      expect(
        await verifyTranscriptPrefixWithRust('/tmp/a.jsonl', {
          prefixSize: 64,
          expectedSha256: fakeSha,
        }),
      ).toEqual({ matched: true });
      expect(
        await verifyTranscriptPrefixWithRust('/tmp/a.jsonl', {
          prefixSize: 64,
          expectedSha256: fakeSha,
        }),
      ).toBeUndefined();
      expect(
        await verifyTranscriptPrefixWithRust('/tmp/a.jsonl', {
          prefixSize: 64,
          expectedSha256: fakeSha,
        }),
      ).toBeUndefined();
      expect(verifyCalls).toBe(7);
      expect(resolveSessionScanner()).toBeUndefined();
      // 8th call does not spawn.
      expect(
        await verifyTranscriptPrefixWithRust('/tmp/a.jsonl', {
          prefixSize: 64,
          expectedSha256: fakeSha,
        }),
      ).toBeUndefined();
      expect(verifyCalls).toBe(7);

      // 2) forEachPrunedTranscriptLine: internal timeout SIGKILL and partial-stdout SIGKILL
      // do not retire and break an external-SIGKILL streak; 2 consecutive zero-stdout external SIGKILLs retire.
      resetSessionScannerCacheForTesting();
      let pruneCalls = 0;
      let internalKillSigkills = 0;
      const pruneModes: Array<
        'timeout-sigkill' | 'partial-sigkill' | 'external-sigkill'
      > = [
        'external-sigkill',
        'timeout-sigkill',
        'external-sigkill',
        'partial-sigkill',
        'external-sigkill',
        'external-sigkill',
      ];
      setSessionScannerSpawnForTesting((() => {
        pruneCalls += 1;
        const mode = pruneModes.shift() ?? 'external-sigkill';
        const proc = new EventEmitter() as EventEmitter & {
          stdout: PassThrough;
          stderr: PassThrough;
          kill: (sig?: string) => boolean;
          unref: () => void;
        };
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.unref = () => {};
        proc.kill = (sig?: string) => {
          if (sig === 'SIGKILL') {
            internalKillSigkills += 1;
            proc.stdout.end();
            proc.stderr.end();
            proc.emit('close', null, 'SIGKILL');
          }
          return true;
        };
        if (mode === 'partial-sigkill') {
          queueMicrotask(() => {
            proc.stdout.write(
              `${JSON.stringify({ version: 1, bytesRead: 10, endsWithNewline: true })}\n`,
            );
            proc.stdout.end();
            proc.stderr.end();
            proc.emit('close', null, 'SIGKILL');
          });
        } else if (mode === 'external-sigkill') {
          queueMicrotask(() => {
            proc.stdout.end();
            proc.stderr.end();
            proc.emit('close', null, 'SIGKILL');
          });
        }
        return proc;
      }) as unknown as SessionScannerSpawn);

      // external-sigkill -> timeout-sigkill -> external-sigkill -> partial-sigkill
      // must each reset the streak and NOT retire the binary. Pass short idleTimeoutMs
      // only to the timeout-sigkill iteration so CI jitter cannot turn external-sigkill
      // into a timeout.
      for (let i = 0; i < 4; i++) {
        expect(
          await forEachPrunedTranscriptLine(
            '/tmp/t.jsonl',
            {
              startOffset: 0,
              endOffset: 100,
              maxLineBytes: 1024,
              ...(i === 1 ? { idleTimeoutMs: 20, maxTimeoutMs: 1_000 } : {}),
            },
            () => {},
          ),
        ).toBeUndefined();
        expect(resolveSessionScanner()).toBeDefined();
      }
      expect(internalKillSigkills).toBe(1);

      // Two consecutive zero-stdout external SIGKILLs retire the binary permanently.
      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/t.jsonl',
          {
            startOffset: 0,
            endOffset: 100,
            maxLineBytes: 1024,
          },
          () => {},
        ),
      ).toBeUndefined();
      expect(resolveSessionScanner()).toBeDefined();
      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/t.jsonl',
          {
            startOffset: 0,
            endOffset: 100,
            maxLineBytes: 1024,
          },
          () => {},
        ),
      ).toBeUndefined();
      expect(pruneCalls).toBe(6);
      expect(resolveSessionScanner()).toBeUndefined();

      // 7th call short-circuits without spawning.
      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/t.jsonl',
          {
            startOffset: 0,
            endOffset: 100,
            maxLineBytes: 1024,
          },
          () => {},
        ),
      ).toBeUndefined();
      expect(pruneCalls).toBe(6);

      // 3) Concurrent in-flight calls that finish with SIGKILL/SIGTERM after
      // another call already retired the binary stay idempotent (single warn, no throw).
      resetSessionScannerCacheForTesting();
      scannerLoggerMocks.warn.mockClear();
      const pendingCbs: Array<(error: Error | null, stdout: string) => void> =
        [];
      setSessionScannerExecFileForTesting(((
        _file: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (error: Error | null, stdout: string) => void,
      ) => {
        pendingCbs.push(cb);
        return undefined as never;
      }) as unknown as SessionScannerExecFile);

      const p1 = scanCatalogWithRust(dir, { binaryPath: bin });
      const p2 = scanCatalogWithRust(dir, { binaryPath: bin });
      const p3 = scanCatalogWithRust(dir, { binaryPath: bin });
      expect(pendingCbs).toHaveLength(3);

      const sigkillErr = () =>
        Object.assign(new Error('killed'), {
          killed: false,
          signal: 'SIGKILL',
          code: null,
        });
      pendingCbs[0]!(sigkillErr(), '');
      pendingCbs[1]!(sigkillErr(), '');
      pendingCbs[2]!(
        Object.assign(new Error('timeout'), {
          killed: true,
          signal: 'SIGTERM',
          code: null,
        }),
        '',
      );
      expect(await Promise.all([p1, p2, p3])).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
      expect(resolveSessionScanner(bin)).toBeUndefined();
      const retireWarnings = scannerLoggerMocks.warn.mock.calls.filter((c) =>
        String(c[0] ?? '').includes('Retiring Rust session-scan helper'),
      );
      expect(retireWarnings).toHaveLength(1);
    } finally {
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resets SIGKILL streak on prune callbackError, clean exit racing AbortSignal, line-too-large, non-permanent spawnError, and healthy prune (R1-1, R1-2, R1-7, M6)', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-sigkill-reset-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const fakeSha = 'b'.repeat(64);

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', bin);

    try {
      const makePruneProc = (
        kind:
          | 'external-sigkill'
          | 'healthy'
          | 'line-too-large'
          | 'emfile-spawn'
          | 'clean-with-abort',
        onAbortTrigger?: () => void,
      ) => {
        const proc = new EventEmitter() as EventEmitter & {
          stdout: PassThrough;
          stderr: PassThrough;
          kill: (sig?: string) => boolean;
          unref: () => void;
        };
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.unref = () => {};
        proc.kill = () => true;

        queueMicrotask(() => {
          if (kind === 'external-sigkill') {
            proc.stdout.end();
            proc.stderr.end();
            proc.emit('close', null, 'SIGKILL');
          } else if (kind === 'healthy') {
            proc.stdout.write(
              `${JSON.stringify({ version: 1, bytesRead: 20, endsWithNewline: true })}\n0\t10\t{"ok":1}\n`,
            );
            proc.stdout.end();
            proc.stderr.end();
            proc.emit('close', 0, null);
          } else if (kind === 'line-too-large') {
            proc.stderr.write(
              `${JSON.stringify({ code: 'line_too_large', measuredBytes: 2048 })}\n`,
            );
            proc.stdout.end();
            proc.stderr.end();
            proc.emit('close', 3, null);
          } else if (kind === 'emfile-spawn') {
            proc.stdout.end();
            proc.stderr.end();
            const err = Object.assign(new Error('EMFILE'), { code: 'EMFILE' });
            proc.emit('error', err);
            proc.emit('close', null, null);
          } else if (kind === 'clean-with-abort') {
            proc.stdout.write(
              `${JSON.stringify({ version: 1, bytesRead: 10, endsWithNewline: true })}\n`,
            );
            proc.stdout.end();
            proc.stderr.end();
            proc.emit('close', 0, null);
            onAbortTrigger?.();
          }
        });
        return proc;
      };

      // R1-1: external-sigkill -> prune whose onLine callback throws -> external-sigkill must NOT retire.
      const r1Modes: Array<'external-sigkill' | 'healthy'> = [
        'external-sigkill',
        'healthy',
        'external-sigkill',
      ];
      setSessionScannerSpawnForTesting((() =>
        makePruneProc(r1Modes.shift()!)) as unknown as SessionScannerSpawn);

      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/t.jsonl',
          { startOffset: 0, endOffset: 100, maxLineBytes: 1024 },
          () => {},
        ),
      ).toBeUndefined();
      const cbErr = new Error('consumer-boom');
      await expect(
        forEachPrunedTranscriptLine(
          '/tmp/t.jsonl',
          { startOffset: 0, endOffset: 100, maxLineBytes: 1024 },
          () => {
            throw cbErr;
          },
        ),
      ).rejects.toBe(cbErr);
      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/t.jsonl',
          { startOffset: 0, endOffset: 100, maxLineBytes: 1024 },
          () => {},
        ),
      ).toBeUndefined();
      expect(resolveSessionScanner()).toBeDefined();
      expect(inspectSessionScannerHealth().available).toBe(true);

      // M6: external-sigkill -> healthy prune -> external-sigkill must NOT retire.
      resetSessionScannerCacheForTesting();
      const m6Modes: Array<'external-sigkill' | 'healthy'> = [
        'external-sigkill',
        'healthy',
        'external-sigkill',
      ];
      setSessionScannerSpawnForTesting((() =>
        makePruneProc(m6Modes.shift()!)) as unknown as SessionScannerSpawn);

      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/t.jsonl',
          { startOffset: 0, endOffset: 100, maxLineBytes: 1024 },
          () => {},
        ),
      ).toBeUndefined();
      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/t.jsonl',
          { startOffset: 0, endOffset: 100, maxLineBytes: 1024 },
          () => {},
        ),
      ).toEqual({ bytesRead: 20, endsWithNewline: true });
      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/t.jsonl',
          { startOffset: 0, endOffset: 100, maxLineBytes: 1024 },
          () => {},
        ),
      ).toBeUndefined();
      expect(resolveSessionScanner()).toBeDefined();

      // R1-7a: external-sigkill -> EXIT_CODE_LINE_TOO_LARGE -> external-sigkill must NOT retire.
      resetSessionScannerCacheForTesting();
      scannerLoggerMocks.warn.mockClear();
      const ltlModes: Array<'external-sigkill' | 'line-too-large'> = [
        'external-sigkill',
        'line-too-large',
        'external-sigkill',
      ];
      setSessionScannerSpawnForTesting((() =>
        makePruneProc(ltlModes.shift()!)) as unknown as SessionScannerSpawn);

      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/t.jsonl',
          { startOffset: 0, endOffset: 100, maxLineBytes: 1024 },
          () => {},
        ),
      ).toBeUndefined();
      await expect(
        forEachPrunedTranscriptLine(
          '/tmp/t.jsonl',
          { startOffset: 0, endOffset: 100, maxLineBytes: 1024 },
          () => {},
        ),
      ).rejects.toThrow(RustTranscriptLineTooLargeError);
      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/t.jsonl',
          { startOffset: 0, endOffset: 100, maxLineBytes: 1024 },
          () => {},
        ),
      ).toBeUndefined();
      expect(resolveSessionScanner()).toBeDefined();
      expect(scannerLoggerMocks.warn).not.toHaveBeenCalled();

      // R1-7b: external-sigkill -> non-permanent spawnError (EMFILE) -> external-sigkill must NOT retire.
      resetSessionScannerCacheForTesting();
      scannerLoggerMocks.warn.mockClear();
      const emfileModes: Array<'external-sigkill' | 'emfile-spawn'> = [
        'external-sigkill',
        'emfile-spawn',
        'external-sigkill',
      ];
      setSessionScannerSpawnForTesting((() =>
        makePruneProc(emfileModes.shift()!)) as unknown as SessionScannerSpawn);

      for (let i = 0; i < 3; i++) {
        expect(
          await forEachPrunedTranscriptLine(
            '/tmp/t.jsonl',
            { startOffset: 0, endOffset: 100, maxLineBytes: 1024 },
            () => {},
          ),
        ).toBeUndefined();
      }
      expect(resolveSessionScanner()).toBeDefined();
      expect(scannerLoggerMocks.warn).not.toHaveBeenCalled();

      // R1-2a: verifyTranscriptPrefixWithRust abort racing a clean exit rejects
      // with signal.reason (abort-beats-success ordering) AND resets the SIGKILL streak.
      resetSessionScannerCacheForTesting();
      const verifySeq: Array<'sigkill' | 'clean-after-abort'> = [
        'sigkill',
        'clean-after-abort',
        'sigkill',
      ];
      setSessionScannerExecFileForTesting(((
        _file: string,
        _args: readonly string[],
        opts: { signal?: AbortSignal },
        cb: (error: Error | null, stdout: string) => void,
      ) => {
        const mode = verifySeq.shift()!;
        if (mode === 'clean-after-abort') {
          opts.signal?.addEventListener(
            'abort',
            () => {
              cb(null, JSON.stringify({ version: 1, matched: true }));
            },
            { once: true },
          );
          return undefined as never;
        }
        cb(
          Object.assign(new Error('killed'), {
            killed: false,
            signal: 'SIGKILL',
            code: null,
          }),
          '',
        );
        return undefined as never;
      }) as unknown as SessionScannerExecFile);

      expect(
        await verifyTranscriptPrefixWithRust('/tmp/a.jsonl', {
          prefixSize: 64,
          expectedSha256: fakeSha,
        }),
      ).toBeUndefined();
      const verifyAc = new AbortController();
      const verifyReason = new Error('abort-won-clean-exit');
      const verifyP = verifyTranscriptPrefixWithRust('/tmp/a.jsonl', {
        prefixSize: 64,
        expectedSha256: fakeSha,
        signal: verifyAc.signal,
      });
      verifyAc.abort(verifyReason);
      await expect(verifyP).rejects.toBe(verifyReason);
      expect(
        await verifyTranscriptPrefixWithRust('/tmp/a.jsonl', {
          prefixSize: 64,
          expectedSha256: fakeSha,
        }),
      ).toBeUndefined();
      expect(resolveSessionScanner()).toBeDefined();

      // R1-2b: runSessionScanner abort racing a clean exit rejects AND resets streak.
      resetSessionScannerCacheForTesting();
      const catalogSeq: Array<'sigkill' | 'clean-after-abort'> = [
        'sigkill',
        'clean-after-abort',
        'sigkill',
      ];
      setSessionScannerExecFileForTesting(((
        _file: string,
        _args: readonly string[],
        opts: { signal?: AbortSignal },
        cb: (error: Error | null, stdout: string) => void,
      ) => {
        const mode = catalogSeq.shift()!;
        if (mode === 'clean-after-abort') {
          opts.signal?.addEventListener(
            'abort',
            () => {
              cb(
                null,
                JSON.stringify({ version: 1, truncated: false, entries: [] }),
              );
            },
            { once: true },
          );
          return undefined as never;
        }
        cb(
          Object.assign(new Error('killed'), {
            killed: false,
            signal: 'SIGKILL',
            code: null,
          }),
          '',
        );
        return undefined as never;
      }) as unknown as SessionScannerExecFile);

      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      const catAc = new AbortController();
      const catReason = new Error('catalog-abort-clean');
      const catP = scanCatalogWithRust(dir, {
        binaryPath: bin,
        signal: catAc.signal,
      });
      catAc.abort(catReason);
      await expect(catP).rejects.toBe(catReason);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(resolveSessionScanner(bin)).toBeDefined();

      // R1-2c: forEachPrunedTranscriptLine abort racing a clean close(0, null) resets streak.
      resetSessionScannerCacheForTesting();
      const pruneAc = new AbortController();
      const pruneReason = new Error('prune-abort-clean');
      const pruneAbortSeq: Array<'external-sigkill' | 'clean-with-abort'> = [
        'external-sigkill',
        'clean-with-abort',
        'external-sigkill',
      ];
      setSessionScannerSpawnForTesting((() =>
        makePruneProc(pruneAbortSeq.shift()!, () =>
          pruneAc.abort(pruneReason),
        )) as unknown as SessionScannerSpawn);

      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/t.jsonl',
          { startOffset: 0, endOffset: 100, maxLineBytes: 1024 },
          () => {},
        ),
      ).toBeUndefined();
      await expect(
        forEachPrunedTranscriptLine(
          '/tmp/t.jsonl',
          {
            startOffset: 0,
            endOffset: 100,
            maxLineBytes: 1024,
            signal: pruneAc.signal,
          },
          () => {},
        ),
      ).rejects.toBe(pruneReason);
      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/t.jsonl',
          { startOffset: 0, endOffset: 100, maxLineBytes: 1024 },
          () => {},
        ),
      ).toBeUndefined();
      expect(resolveSessionScanner()).toBeDefined();
    } finally {
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('expires SIGKILL streak past 5m window, enforces 256-entry bound, shares outcomes with sibling scanners, and deduplicates concurrent direct retirements (R1-3, R1-6)', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-sigkill-r13-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const transcript = path.join(dir, 'session.jsonl');
    fs.writeFileSync(transcript, '{}\n');

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_PR_COMMAND_SCAN', '');
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', bin);

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-09T07:00:00.000Z'));
    try {
      // 1) Time window: two empty-stdout SIGKILLs separated by > 5m do NOT retire.
      setSessionScannerExecFileForTesting(((
        _file: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (error: Error | null, stdout: string) => void,
      ) => {
        cb(
          Object.assign(new Error('killed'), {
            killed: false,
            signal: 'SIGKILL',
            code: null,
          }),
          '',
        );
        return undefined as never;
      }) as unknown as SessionScannerExecFile);

      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      vi.advanceTimersByTime(5 * 60_000 + 1);
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(resolveSessionScanner(bin)).toBeDefined();

      // 2) Sibling scanner outcome sharing: a healthy scan-pr-commands run between
      // two catalog SIGKILLs resets the streak; 2 consecutive empty-stdout SIGKILLs
      // inside scan-pr-commands retire the shared binary globally.
      resetSessionScannerCacheForTesting();
      resetPrCommandScannerForTesting();
      setSessionScannerExecFileForTesting(((
        _file: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (error: Error | null, stdout: string) => void,
      ) => {
        cb(
          Object.assign(new Error('killed'), {
            killed: false,
            signal: 'SIGKILL',
            code: null,
          }),
          '',
        );
        return undefined as never;
      }) as unknown as SessionScannerExecFile);

      const prModes: Array<'healthy' | 'sigkill-empty'> = [
        'healthy',
        'sigkill-empty',
        'sigkill-empty',
      ];
      setPrCommandScannerSpawnForTesting((() => {
        const mode = prModes.shift()!;
        const proc = new EventEmitter() as EventEmitter & {
          stdin: PassThrough;
          stdout: PassThrough;
          stderr: PassThrough;
          kill: () => boolean;
        };
        proc.stdin = new PassThrough();
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.kill = () => true;
        queueMicrotask(() => {
          if (mode === 'healthy') {
            proc.stdout.write(
              `${JSON.stringify({ type: 'header', version: 1 })}\n` +
                `${JSON.stringify({ type: 'file', idx: 0, status: 'skip' })}\n` +
                `${JSON.stringify({ type: 'done' })}\n`,
            );
            proc.stdout.end();
            proc.stderr.end();
            proc.emit('close', 0, null);
          } else {
            proc.stdout.end();
            proc.stderr.end();
            proc.emit('close', null, 'SIGKILL');
          }
        });
        return proc;
      }) as unknown as PrCommandScannerSpawn);

      // Catalog SIGKILL #1 -> healthy sibling scan-pr-commands -> Catalog SIGKILL #2: not retired.
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      const prOk = await scanPrCommandsWithRust([transcript]);
      expect(prOk?.get(transcript)).toEqual({ status: 'skip' });
      expect(
        await scanCatalogWithRust(dir, { binaryPath: bin }),
      ).toBeUndefined();
      expect(resolveSessionScanner(bin)).toBeDefined();

      // Now 2 consecutive empty-stdout SIGKILLs in scan-pr-commands retire the shared binary.
      // Clear streak first via healthy outcome, then trigger 2 sibling SIGKILLs.
      recordSessionScannerOutcome(fs.realpathSync(bin), 'healthy');
      expect(await scanPrCommandsWithRust([transcript])).toBeNull();
      expect(resolveSessionScanner(bin)).toBeDefined();
      expect(await scanPrCommandsWithRust([transcript])).toBeNull();
      expect(resolveSessionScanner(bin)).toBeUndefined();
      expect(inspectSessionScannerHealth()).toMatchObject({
        available: false,
        retired: true,
        retiredReason:
          '2 consecutive empty-stdout SIGKILL exits (scan-pr-commands)',
      });

      // 3) 256-entry cap: inserting 256 newer binaries evicts the oldest entry.
      resetSessionScannerCacheForTesting();
      expect(recordSessionScannerOutcome('/fake/bin-0', 'sigkill-empty')).toBe(
        false,
      );
      for (let i = 1; i <= 256; i++) {
        expect(
          recordSessionScannerOutcome(`/fake/bin-${i}`, 'sigkill-empty'),
        ).toBe(false);
      }
      // /fake/bin-0 was evicted at the 256-entry cap, so one more SIGKILL starts at 1 (not 2).
      expect(recordSessionScannerOutcome('/fake/bin-0', 'sigkill-empty')).toBe(
        false,
      );

      // 4) R1-6: Two concurrent forEachPrunedTranscriptLine permanent exit-127
      // completions directly call retireSessionScannerBinary twice; the guard
      // inside retireSessionScannerBinary must emit exactly one warning.
      resetSessionScannerCacheForTesting();
      scannerLoggerMocks.warn.mockClear();
      const closeProcs: Array<() => void> = [];
      setSessionScannerSpawnForTesting((() => {
        const proc = new EventEmitter() as EventEmitter & {
          stdout: PassThrough;
          stderr: PassThrough;
          kill: () => boolean;
          unref: () => void;
        };
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.kill = () => true;
        proc.unref = () => {};
        closeProcs.push(() => {
          proc.stdout.end();
          proc.stderr.end();
          proc.emit('close', 127, null);
        });
        return proc;
      }) as unknown as SessionScannerSpawn);

      const prune1 = forEachPrunedTranscriptLine(
        '/tmp/t.jsonl',
        { startOffset: 0, endOffset: 100, maxLineBytes: 1024 },
        () => {},
      );
      const prune2 = forEachPrunedTranscriptLine(
        '/tmp/t.jsonl',
        { startOffset: 0, endOffset: 100, maxLineBytes: 1024 },
        () => {},
      );
      expect(closeProcs).toHaveLength(2);
      closeProcs[0]!();
      closeProcs[1]!();
      expect(await Promise.all([prune1, prune2])).toEqual([
        undefined,
        undefined,
      ]);
      expect(resolveSessionScanner()).toBeUndefined();
      const directRetireWarnings = scannerLoggerMocks.warn.mock.calls.filter(
        (c) => String(c[0] ?? '').includes('Retiring Rust session-scan helper'),
      );
      expect(directRetireWarnings).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      resetPrCommandScannerForTesting();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps inactivity watchdog SIGKILL safe on sync-close children and shares SIGKILL retirement across search, artifact, and usage sibling scanners', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-siblings-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const transcript = path.join(dir, 'session.jsonl');
    fs.writeFileSync(transcript, '{}\n');
    const realBin = fs.realpathSync(bin);

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_PR_COMMAND_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_ARTIFACT_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_USAGE_SCAN', '');
    vi.stubEnv('QWEN_USAGE_REPLAY_MIN_FILES', '1');
    vi.stubEnv('QWEN_TOKEN_LEDGER_MIN_BYTES', '1');
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', bin);

    const makeMockProc = (
      behavior:
        | { kind: 'sigkill-empty' }
        | { kind: 'healthy'; stdout: string }
        | { kind: 'watchdog-sync-close' },
    ) => {
      const proc = new EventEmitter() as EventEmitter & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        kill: (sig?: string) => boolean;
      };
      proc.stdin = new PassThrough();
      proc.stdout = new PassThrough();
      proc.stderr = new PassThrough();
      proc.kill = (sig?: string) => {
        if (behavior.kind === 'watchdog-sync-close' && sig === 'SIGKILL') {
          // Emit close synchronously inside kill('SIGKILL') to verify onTimeout
          // ran first and marked timedOut/settled before close ran.
          proc.stdout.end();
          proc.stderr.end();
          proc.emit('close', null, 'SIGKILL');
        }
        return true;
      };
      if (behavior.kind === 'sigkill-empty') {
        queueMicrotask(() => {
          proc.stdout.end();
          proc.stderr.end();
          proc.emit('close', null, 'SIGKILL');
        });
      } else if (behavior.kind === 'healthy') {
        queueMicrotask(() => {
          proc.stdout.write(behavior.stdout);
          proc.stdout.end();
          proc.stderr.end();
          proc.emit('close', 0, null);
        });
      }
      return proc;
    };

    try {
      // 1) Watchdog firing on a sync-close child must NOT misclassify internal
      // SIGKILL as external sigkill-empty; instead it resets the streak.
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-09T07:30:00.000Z'));
      resetSessionScannerCacheForTesting();
      resetPrCommandScannerForTesting();
      expect(recordSessionScannerOutcome(realBin, 'sigkill-empty')).toBe(false);
      setPrCommandScannerSpawnForTesting((() =>
        makeMockProc({
          kind: 'watchdog-sync-close',
        })) as unknown as PrCommandScannerSpawn);
      const watchdogPromise = scanPrCommandsWithRust([transcript]);
      await vi.advanceTimersByTimeAsync(30_001);
      expect(await watchdogPromise).toBeNull();
      expect(resolveSessionScanner()).toBeDefined();
      // One more external SIGKILL must still be count 1 (streak was reset by timeout).
      expect(recordSessionScannerOutcome(realBin, 'sigkill-empty')).toBe(false);
      expect(resolveSessionScanner()).toBeDefined();
      vi.useRealTimers();

      // 2) searchSessionsWithRust: healthy resets streak; 2 empty SIGKILLs retire globally.
      resetSessionScannerCacheForTesting();
      resetSessionSearchScannerForTesting();
      const searchQueue = [
        {
          kind: 'healthy' as const,
          stdout:
            `${JSON.stringify({ type: 'header', version: 1 })}\n` +
            `${JSON.stringify({ type: 'done' })}\n`,
        },
        { kind: 'sigkill-empty' as const },
        { kind: 'sigkill-empty' as const },
      ];
      setSessionSearchSpawnForTesting((() =>
        makeMockProc(searchQueue.shift()!)) as unknown as SessionSearchSpawn);
      expect(recordSessionScannerOutcome(realBin, 'sigkill-empty')).toBe(false);
      expect(
        await searchSessionsWithRust({
          chatsDir: dir,
          lowerQuery: 'needle',
          maxFiles: 10,
          maxResults: 10,
          belongsToProject: async () => true,
        }),
      ).toEqual([]);
      // Healthy search reset the streak, so 1st SIGKILL does not retire yet.
      expect(
        await searchSessionsWithRust({
          chatsDir: dir,
          lowerQuery: 'needle',
          maxFiles: 10,
          maxResults: 10,
          belongsToProject: async () => true,
        }),
      ).toBeUndefined();
      expect(resolveSessionScanner()).toBeDefined();
      // 2nd consecutive empty-stdout SIGKILL retires globally.
      expect(
        await searchSessionsWithRust({
          chatsDir: dir,
          lowerQuery: 'needle',
          maxFiles: 10,
          maxResults: 10,
          belongsToProject: async () => true,
        }),
      ).toBeUndefined();
      expect(resolveSessionScanner()).toBeUndefined();
      expect(inspectSessionScannerHealth()).toMatchObject({
        available: false,
        retired: true,
        retiredReason:
          '2 consecutive empty-stdout SIGKILL exits (search-sessions)',
      });

      // 3) scanSessionArtifactsBatchWithRust: healthy resets; 2 empty SIGKILLs retire globally.
      resetSessionScannerCacheForTesting();
      resetSessionArtifactScannerForTesting();
      const artQueue = [
        {
          kind: 'healthy' as const,
          stdout:
            `${JSON.stringify({ type: 'header', version: 1 })}\n` +
            `${JSON.stringify({ type: 'result', key: 'k1', status: 'empty' })}\n` +
            `${JSON.stringify({ type: 'done' })}\n`,
        },
        { kind: 'sigkill-empty' as const },
        { kind: 'sigkill-empty' as const },
      ];
      setSessionArtifactScanSpawnForTesting((() =>
        makeMockProc(
          artQueue.shift()!,
        )) as unknown as SessionArtifactScanSpawn);
      const artTargets = [
        {
          key: 'k1',
          filePath: transcript,
          expectedSessionId: '55555555-5555-4555-8555-555555555501',
          expectedSize: 3,
        },
      ];
      expect(recordSessionScannerOutcome(realBin, 'sigkill-empty')).toBe(false);
      expect(
        (await scanSessionArtifactsBatchWithRust(artTargets))?.get('k1'),
      ).toEqual({ key: 'k1', status: 'empty' });
      expect(
        await scanSessionArtifactsBatchWithRust(artTargets),
      ).toBeUndefined();
      expect(resolveSessionScanner()).toBeDefined();
      expect(
        await scanSessionArtifactsBatchWithRust(artTargets),
      ).toBeUndefined();
      expect(resolveSessionScanner()).toBeUndefined();
      expect(inspectSessionScannerHealth()).toMatchObject({
        available: false,
        retired: true,
        retiredReason:
          '2 consecutive empty-stdout SIGKILL exits (scan-artifacts)',
      });

      // 4) usage-scanner: summarizeUsageTranscriptsWithRust & aggregateTokenUsageMonthWithRust.
      resetSessionScannerCacheForTesting();
      resetUsageScannerForTesting();
      const usageQueue = [
        {
          kind: 'healthy' as const,
          stdout:
            `${JSON.stringify({ type: 'header', version: 1 })}\n` +
            `${JSON.stringify({ type: 'file', idx: 0, status: 'empty' })}\n` +
            `${JSON.stringify({ type: 'done' })}\n`,
        },
        { kind: 'sigkill-empty' as const },
        { kind: 'sigkill-empty' as const },
      ];
      setUsageScannerSpawnForTesting((() =>
        makeMockProc(usageQueue.shift()!)) as unknown as UsageScannerSpawn);
      const usageCandidates = [{ filePath: transcript, size: 3 }];
      expect(recordSessionScannerOutcome(realBin, 'sigkill-empty')).toBe(false);
      expect(
        (await summarizeUsageTranscriptsWithRust(usageCandidates))?.get(
          transcript,
        ),
      ).toEqual({ status: 'empty' });
      expect(
        await summarizeUsageTranscriptsWithRust(usageCandidates),
      ).toBeNull();
      expect(resolveSessionScanner()).toBeDefined();
      expect(
        await summarizeUsageTranscriptsWithRust(usageCandidates),
      ).toBeNull();
      expect(resolveSessionScanner()).toBeUndefined();
      expect(inspectSessionScannerHealth()).toMatchObject({
        available: false,
        retired: true,
        retiredReason:
          '2 consecutive empty-stdout SIGKILL exits (summarize-usage)',
      });

      resetSessionScannerCacheForTesting();
      resetUsageScannerForTesting();
      const ledgerQueue = [
        {
          kind: 'healthy' as const,
          stdout: JSON.stringify({
            version: 1,
            status: 'ok',
            dropped: 0,
            validCount: 0,
            incompleteEvidence: false,
            days: [],
            executionRecords: [],
            latestDay: null,
            latestDayRecords: null,
          }),
        },
        { kind: 'sigkill-empty' as const },
        { kind: 'sigkill-empty' as const },
      ];
      setUsageScannerSpawnForTesting((() =>
        makeMockProc(ledgerQueue.shift()!)) as unknown as UsageScannerSpawn);
      expect(recordSessionScannerOutcome(realBin, 'sigkill-empty')).toBe(false);
      expect(
        await aggregateTokenUsageMonthWithRust(transcript, '2026-12-01', 128),
      ).toMatchObject({ validCount: 0 });
      expect(
        await aggregateTokenUsageMonthWithRust(transcript, '2026-12-01', 128),
      ).toBeNull();
      expect(resolveSessionScanner()).toBeDefined();
      expect(
        await aggregateTokenUsageMonthWithRust(transcript, '2026-12-01', 128),
      ).toBeNull();
      expect(resolveSessionScanner()).toBeUndefined();
      expect(inspectSessionScannerHealth()).toMatchObject({
        available: false,
        retired: true,
        retiredReason:
          '2 consecutive empty-stdout SIGKILL exits (aggregate-token-ledger)',
      });
    } finally {
      vi.useRealTimers();
      resetPrCommandScannerForTesting();
      resetSessionSearchScannerForTesting();
      resetSessionArtifactScannerForTesting();
      resetUsageScannerForTesting();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resets streak on search mid-I/O abort after clean close(0,null), survives symlink target removal, and guards partial-stdout SIGKILL + internal timeouts across all sibling scanners (R2-1, R2-3, R2-4, R2-5)', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-r2-'));
    const bin = path.join(dir, 'qwen-session-scan');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const transcript = path.join(dir, 'session.jsonl');
    fs.writeFileSync(transcript, '{}\n');
    const realBin = fs.realpathSync(bin);

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_PR_COMMAND_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_ARTIFACT_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_USAGE_SCAN', '');
    vi.stubEnv('QWEN_USAGE_REPLAY_MIN_FILES', '1');
    vi.stubEnv('QWEN_TOKEN_LEDGER_MIN_BYTES', '1');
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', bin);

    try {
      // R2-5: Retirement indexed by pre-realpath candidate survives symlink target removal.
      resetSessionScannerCacheForTesting();
      const linkPath = path.join(dir, 'helper-link');
      fs.symlinkSync(realBin, linkPath);
      vi.stubEnv('QWEN_SESSION_SCAN_BIN', linkPath);
      expect(recordSessionScannerOutcome(realBin, 'sigkill-empty')).toBe(false);
      expect(recordSessionScannerOutcome(realBin, 'sigkill-empty')).toBe(true);
      expect(inspectSessionScannerHealth()).toMatchObject({
        available: false,
        retired: true,
      });
      // Remove the real target file so realpathSync(linkPath) would throw.
      fs.rmSync(realBin);
      expect(inspectSessionScannerHealth()).toMatchObject({
        available: false,
        retired: true,
      });
      // Restore for subsequent subtests.
      fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      vi.stubEnv('QWEN_SESSION_SCAN_BIN', bin);

      // R2-1: Search mid-I/O abort after helper already emitted done and close(0,null)
      // must reset the streak in the catch path; an onAbort-only exit (no close) must NOT reset.
      resetSessionScannerCacheForTesting();
      resetSessionSearchScannerForTesting();
      expect(recordSessionScannerOutcome(realBin, 'sigkill-empty')).toBe(false);

      const searchAc = new AbortController();
      const searchReason = new Error('search-mid-io-abort');
      setSessionSearchSpawnForTesting((() => {
        const proc = new EventEmitter() as EventEmitter & {
          stdin: PassThrough;
          stdout: PassThrough;
          stderr: PassThrough;
          kill: () => boolean;
        };
        proc.stdin = new PassThrough();
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.kill = () => true;
        queueMicrotask(() => {
          proc.stdout.write(
            `${JSON.stringify({ type: 'header', version: 1 })}\n` +
              `${JSON.stringify({ type: 'fallback', name: 'session.jsonl' })}\n` +
              `${JSON.stringify({ type: 'done' })}\n`,
          );
          proc.stdout.end();
          proc.stderr.end();
          proc.emit('close', 0, null);
          searchAc.abort(searchReason);
        });
        return proc;
      }) as unknown as SessionSearchSpawn);

      await expect(
        searchSessionsWithRust({
          chatsDir: dir,
          lowerQuery: 'needle',
          maxFiles: 10,
          maxResults: 10,
          belongsToProject: async () => true,
          signal: searchAc.signal,
        }),
      ).rejects.toBe(searchReason);
      // Clean exit racing abort reset the streak, so next sigkill must NOT retire.
      expect(recordSessionScannerOutcome(realBin, 'sigkill-empty')).toBe(false);
      expect(resolveSessionScanner()).toBeDefined();

      // R2-3: Partial-stdout SIGKILL on each of the 4 sibling scanners resets / does not retire.
      const partialCases: Array<{
        name: string;
        setup: () => void;
        run: () => Promise<unknown>;
      }> = [
        {
          name: 'search-sessions',
          setup: () => {
            resetSessionSearchScannerForTesting();
            setSessionSearchSpawnForTesting((() => {
              const proc = new EventEmitter() as EventEmitter & {
                stdin: PassThrough;
                stdout: PassThrough;
                stderr: PassThrough;
                kill: () => boolean;
              };
              proc.stdin = new PassThrough();
              proc.stdout = new PassThrough();
              proc.stderr = new PassThrough();
              proc.kill = () => true;
              queueMicrotask(() => {
                proc.stdout.write(
                  `${JSON.stringify({ type: 'header', version: 1 })}\n`,
                );
                proc.stdout.end();
                proc.stderr.end();
                proc.emit('close', null, 'SIGKILL');
              });
              return proc;
            }) as unknown as SessionSearchSpawn);
          },
          run: () =>
            searchSessionsWithRust({
              chatsDir: dir,
              lowerQuery: 'needle',
              maxFiles: 10,
              maxResults: 10,
              belongsToProject: async () => true,
            }),
        },
        {
          name: 'scan-artifacts',
          setup: () => {
            resetSessionArtifactScannerForTesting();
            setSessionArtifactScanSpawnForTesting((() => {
              const proc = new EventEmitter() as EventEmitter & {
                stdin: PassThrough;
                stdout: PassThrough;
                stderr: PassThrough;
                kill: () => boolean;
              };
              proc.stdin = new PassThrough();
              proc.stdout = new PassThrough();
              proc.stderr = new PassThrough();
              proc.kill = () => true;
              queueMicrotask(() => {
                proc.stdout.write(
                  `${JSON.stringify({ type: 'header', version: 1 })}\n`,
                );
                proc.stdout.end();
                proc.stderr.end();
                proc.emit('close', null, 'SIGKILL');
              });
              return proc;
            }) as unknown as SessionArtifactScanSpawn);
          },
          run: () =>
            scanSessionArtifactsBatchWithRust([
              {
                key: 'k1',
                filePath: transcript,
                expectedSessionId: '55555555-5555-4555-8555-555555555501',
                expectedSize: 3,
              },
            ]),
        },
        {
          name: 'summarize-usage',
          setup: () => {
            resetUsageScannerForTesting();
            setUsageScannerSpawnForTesting((() => {
              const proc = new EventEmitter() as EventEmitter & {
                stdin: PassThrough;
                stdout: PassThrough;
                stderr: PassThrough;
                kill: () => boolean;
              };
              proc.stdin = new PassThrough();
              proc.stdout = new PassThrough();
              proc.stderr = new PassThrough();
              proc.kill = () => true;
              queueMicrotask(() => {
                proc.stdout.write(
                  `${JSON.stringify({ type: 'header', version: 1 })}\n`,
                );
                proc.stdout.end();
                proc.stderr.end();
                proc.emit('close', null, 'SIGKILL');
              });
              return proc;
            }) as unknown as UsageScannerSpawn);
          },
          run: () =>
            summarizeUsageTranscriptsWithRust([
              { filePath: transcript, size: 3 },
            ]),
        },
        {
          name: 'scan-pr-commands',
          setup: () => {
            resetPrCommandScannerForTesting();
            setPrCommandScannerSpawnForTesting((() => {
              const proc = new EventEmitter() as EventEmitter & {
                stdin: PassThrough;
                stdout: PassThrough;
                stderr: PassThrough;
                kill: () => boolean;
              };
              proc.stdin = new PassThrough();
              proc.stdout = new PassThrough();
              proc.stderr = new PassThrough();
              proc.kill = () => true;
              queueMicrotask(() => {
                proc.stdout.write(
                  `${JSON.stringify({ type: 'header', version: 1 })}\n`,
                );
                proc.stdout.end();
                proc.stderr.end();
                proc.emit('close', null, 'SIGKILL');
              });
              return proc;
            }) as unknown as PrCommandScannerSpawn);
          },
          run: () => scanPrCommandsWithRust([transcript]),
        },
      ];

      for (const tc of partialCases) {
        resetSessionScannerCacheForTesting();
        tc.setup();
        expect(recordSessionScannerOutcome(realBin, 'sigkill-empty')).toBe(
          false,
        );
        await tc.run(); // partial-stdout SIGKILL -> healthy reset
        expect(recordSessionScannerOutcome(realBin, 'sigkill-empty')).toBe(
          false,
        );
        expect(resolveSessionScanner()).toBeDefined();
      }

      // R2-4: Internal timeout / protocol abort interleaved between two external SIGKILLs
      // must reset the streak for each sibling scanner.
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-09T08:00:00.000Z'));
      const timeoutCases: Array<{
        name: string;
        setup: () => void;
        run: () => Promise<unknown>;
      }> = [
        {
          name: 'search-sessions timeout',
          setup: () => {
            resetSessionSearchScannerForTesting();
            setSessionSearchSpawnForTesting((() => {
              const proc = new EventEmitter() as EventEmitter & {
                stdin: PassThrough;
                stdout: PassThrough;
                stderr: PassThrough;
                kill: () => boolean;
              };
              proc.stdin = new PassThrough();
              proc.stdout = new PassThrough();
              proc.stderr = new PassThrough();
              proc.kill = () => true;
              // Never emits stdout -> inactivity watchdog fires.
              return proc;
            }) as unknown as SessionSearchSpawn);
          },
          run: () =>
            searchSessionsWithRust({
              chatsDir: dir,
              lowerQuery: 'needle',
              maxFiles: 10,
              maxResults: 10,
              belongsToProject: async () => true,
            }),
        },
        {
          name: 'scan-artifacts protocol abort',
          setup: () => {
            resetSessionArtifactScannerForTesting();
            setSessionArtifactScanSpawnForTesting((() => {
              const proc = new EventEmitter() as EventEmitter & {
                stdin: PassThrough;
                stdout: PassThrough;
                stderr: PassThrough;
                kill: () => boolean;
              };
              proc.stdin = new PassThrough();
              proc.stdout = new PassThrough();
              proc.stderr = new PassThrough();
              proc.kill = () => true;
              queueMicrotask(() => {
                proc.stdout.write('{"type":"junk"}\n');
                proc.stdout.end();
                proc.stderr.end();
                proc.emit('close', null, 'SIGKILL');
              });
              return proc;
            }) as unknown as SessionArtifactScanSpawn);
          },
          run: () =>
            scanSessionArtifactsBatchWithRust([
              {
                key: 'k1',
                filePath: transcript,
                expectedSessionId: '55555555-5555-4555-8555-555555555501',
                expectedSize: 3,
              },
            ]),
        },
        {
          name: 'summarize-usage watchdog',
          setup: () => {
            resetUsageScannerForTesting();
            setUsageScannerSpawnForTesting((() => {
              const proc = new EventEmitter() as EventEmitter & {
                stdin: PassThrough;
                stdout: PassThrough;
                stderr: PassThrough;
                kill: () => boolean;
              };
              proc.stdin = new PassThrough();
              proc.stdout = new PassThrough();
              proc.stderr = new PassThrough();
              proc.kill = () => true;
              return proc;
            }) as unknown as UsageScannerSpawn);
          },
          run: () =>
            summarizeUsageTranscriptsWithRust([
              { filePath: transcript, size: 3 },
            ]),
        },
        {
          name: 'scan-pr-commands protocol abort',
          setup: () => {
            resetPrCommandScannerForTesting();
            setPrCommandScannerSpawnForTesting((() => {
              const proc = new EventEmitter() as EventEmitter & {
                stdin: PassThrough;
                stdout: PassThrough;
                stderr: PassThrough;
                kill: () => boolean;
              };
              proc.stdin = new PassThrough();
              proc.stdout = new PassThrough();
              proc.stderr = new PassThrough();
              proc.kill = () => true;
              queueMicrotask(() => {
                proc.stdout.write('{"type":"junk"}\n');
                proc.stdout.end();
                proc.stderr.end();
                proc.emit('close', null, 'SIGKILL');
              });
              return proc;
            }) as unknown as PrCommandScannerSpawn);
          },
          run: () => scanPrCommandsWithRust([transcript]),
        },
      ];

      for (const tc of timeoutCases) {
        resetSessionScannerCacheForTesting();
        tc.setup();
        expect(recordSessionScannerOutcome(realBin, 'sigkill-empty')).toBe(
          false,
        );
        const p = tc.run();
        await vi.advanceTimersByTimeAsync(30_001);
        await p;
        expect(recordSessionScannerOutcome(realBin, 'sigkill-empty')).toBe(
          false,
        );
        expect(resolveSessionScanner()).toBeDefined();
      }
    } finally {
      vi.useRealTimers();
      resetPrCommandScannerForTesting();
      resetSessionSearchScannerForTesting();
      resetSessionArtifactScannerForTesting();
      resetUsageScannerForTesting();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('guards cross-binary env override pollution and pins discoverAndSummarizeUsageWithRust streak resets and retirement', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-scan-discover-'));
    const binA = path.join(dir, 'helper-a');
    const binB = path.join(dir, 'helper-b');
    fs.writeFileSync(binA, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(binB, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const realB = fs.realpathSync(binB);

    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_DISABLE_RUST_USAGE_SCAN', '');
    vi.stubEnv('QWEN_USAGE_REPLAY_MIN_FILES', '1');
    vi.stubEnv('QWEN_SESSION_SCAN_BIN', binA);

    try {
      // 1) Retiring explicit binB must NOT pollute env override binA.
      resetSessionScannerCacheForTesting();
      expect(recordSessionScannerOutcome(realB, 'sigkill-empty')).toBe(false);
      expect(recordSessionScannerOutcome(realB, 'sigkill-empty')).toBe(true);
      expect(resolveSessionScanner(binB)).toBeUndefined();
      expect(resolveSessionScanner(binA)).toBeDefined();
      expect(inspectSessionScannerHealth().available).toBe(true);

      // 2) discoverAndSummarizeUsageWithRust: healthy -> sigkill -> sigkill retires globally;
      // partial-stdout SIGKILL and internal watchdog timeout reset the streak.
      resetSessionScannerCacheForTesting();
      resetUsageScannerForTesting();
      vi.stubEnv('QWEN_SESSION_SCAN_BIN', binB);

      const discQueue: Array<
        'healthy' | 'partial-sigkill' | 'timeout' | 'sigkill-empty'
      > = [
        'healthy',
        'partial-sigkill',
        'sigkill-empty',
        'timeout',
        'sigkill-empty',
        'sigkill-empty',
      ];

      setUsageScannerSpawnForTesting((() => {
        const mode = discQueue.shift()!;
        const proc = new EventEmitter() as EventEmitter & {
          stdin: PassThrough;
          stdout: PassThrough;
          stderr: PassThrough;
          kill: () => boolean;
        };
        proc.stdin = new PassThrough();
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.kill = () => true;

        if (mode === 'healthy') {
          queueMicrotask(() => {
            proc.stdout.write(
              `${JSON.stringify({ type: 'header', version: 1 })}\n` +
                `${JSON.stringify({ type: 'done', discovered: 0 })}\n`,
            );
            proc.stdout.end();
            proc.stderr.end();
            proc.emit('close', 0, null);
          });
        } else if (mode === 'partial-sigkill') {
          queueMicrotask(() => {
            proc.stdout.write(
              `${JSON.stringify({ type: 'header', version: 1 })}\n`,
            );
            proc.stdout.end();
            proc.stderr.end();
            proc.emit('close', null, 'SIGKILL');
          });
        } else if (mode === 'sigkill-empty') {
          queueMicrotask(() => {
            proc.stdout.end();
            proc.stderr.end();
            proc.emit('close', null, 'SIGKILL');
          });
        }
        // 'timeout' -> never emits stdout; watchdog will fire.
        return proc;
      }) as unknown as UsageScannerSpawn);

      const discOpts = { projectsDir: dir };

      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-09T08:30:00.000Z'));

      // healthy resets pre-seeded streak
      expect(recordSessionScannerOutcome(realB, 'sigkill-empty')).toBe(false);
      expect(await discoverAndSummarizeUsageWithRust(discOpts)).toEqual({
        entries: [],
        dirErrors: [],
      });
      expect(resolveSessionScanner()).toBeDefined();

      // partial-sigkill resets
      expect(recordSessionScannerOutcome(realB, 'sigkill-empty')).toBe(false);
      expect(await discoverAndSummarizeUsageWithRust(discOpts)).toBeNull();
      expect(resolveSessionScanner()).toBeDefined();

      // 1st empty sigkill does not retire yet
      expect(await discoverAndSummarizeUsageWithRust(discOpts)).toBeNull();
      expect(resolveSessionScanner()).toBeDefined();

      // internal watchdog timeout resets streak
      const pTimeout = discoverAndSummarizeUsageWithRust(discOpts);
      await vi.advanceTimersByTimeAsync(30_001);
      expect(await pTimeout).toBeNull();
      expect(resolveSessionScanner()).toBeDefined();

      // 2 consecutive empty sigkills now retire globally
      expect(await discoverAndSummarizeUsageWithRust(discOpts)).toBeNull();
      expect(resolveSessionScanner()).toBeDefined();
      expect(await discoverAndSummarizeUsageWithRust(discOpts)).toBeNull();
      expect(resolveSessionScanner()).toBeUndefined();
      expect(inspectSessionScannerHealth()).toMatchObject({
        available: false,
        retired: true,
        retiredReason:
          '2 consecutive empty-stdout SIGKILL exits (summarize-usage-discover)',
      });
    } finally {
      vi.useRealTimers();
      resetUsageScannerForTesting();
      resetSessionScannerCacheForTesting();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!hasLocalScanner)(
  'Rust dual-track SessionService parity',
  () => {
    let root: string;
    let otherRoot: string;
    let runtimeBaseDir: string;
    let service: SessionService;
    let chatsDir: string;

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(tmpdir(), 'qwen-rust-scan-'));
      otherRoot = path.join(root, 'other-project');
      runtimeBaseDir = path.join(root, '.qwen');
      service = new SessionService(root, { runtimeBaseDir });
      chatsDir = service.getChatsDirForArchiveState('active');
      fs.mkdirSync(chatsDir, { recursive: true });
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      resetSessionScannerCacheForTesting();
      fs.rmSync(root, { recursive: true, force: true });
    });

    function makeLine(
      sessionId: string,
      type: string,
      fields: Record<string, unknown> = {},
      cwd = root,
    ): string {
      return JSON.stringify({
        type,
        uuid: 'rec-uuid',
        parentUuid: null,
        cwd,
        sessionId,
        timestamp: '2026-12-03T00:00:00.000Z',
        gitBranch: 'main',
        ...fields,
      });
    }

    function writeSession(
      sessionId: string,
      content: string,
      mtimeMs: number,
    ): string {
      const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
      fs.writeFileSync(filePath, content);
      const sec = mtimeMs / 1000;
      fs.utimesSync(filePath, sec, sec);
      return filePath;
    }

    async function listWithMode(
      useRust: boolean,
      options: Parameters<SessionService['listSessions']>[0] = {},
    ) {
      if (useRust) {
        vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
        vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', '0');
      } else {
        vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '1');
      }
      return service.listSessions({ forCatalog: true, ...options });
    }

    const tagExpansion = 'Internal deployment instructions';
    it.each([
      { inputAnnotations: [], prompt: tagExpansion, fallbacks: 0 },
      {
        inputAnnotations: [
          {
            type: 'reference',
            start: 0,
            end: tagExpansion.length,
            text: tagExpansion,
            reference: { id: 'deployment-checklist' },
          },
        ],
        prompt: 'deployment-checklist',
        fallbacks: 1,
      },
    ])(
      'returns "$prompt" for the first prompt in both catalog modes',
      async ({ inputAnnotations, prompt, fallbacks }) => {
        const sessionId = '11111111-1111-4111-8111-111111111111';
        writeSession(
          sessionId,
          makeLine(sessionId, 'user', {
            systemPayload: { displayText: tagExpansion, inputAnnotations },
          }),
          1_760_000_000_000,
        );

        const js = await listWithMode(false);
        expect(js.items).toMatchObject([{ sessionId, prompt }]);
        expect(await listWithMode(true)).toEqual({
          ...js,
          catalogReadFallbacks: fallbacks,
        });
      },
    );

    it('matches JS output byte-for-byte across diverse transcript shapes', async () => {
      const baseTime = 1_760_000_000_000;
      const ids = {
        crlf: '11111111-1111-4111-8111-111111111111',
        unicode: '22222222-2222-4222-8222-222222222222',
        memSnap: '33333333-3333-4333-8333-333333333333',
        displayEmpty: '44444444-4444-4444-8444-444444444444',
        legacyEmptySource: '55555555-5555-4555-8555-555555555555',
        longTailSource: '66666666-6666-4666-8666-666666666666',
        sidecarOnly: '77777777-7777-4777-8777-777777777777',
        glued: '88888888-8888-4888-8888-888888888888',
        managedHeader: '99999999-9999-4999-8999-999999999999',
        managedOwner: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        longFirstLine: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        otherProject: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        tieA: 'dddddddd-dddd-4ddd-8ddd-ddddddddddda',
        tieB: 'dddddddd-dddd-4ddd-8ddd-dddddddddddb',
      };

      // 1. Short CRLF with parent_session, source, auto then manual title
      writeSession(
        ids.crlf,
        [
          makeLine(ids.crlf, 'system', {
            subtype: 'parent_session',
            systemPayload: { parentSessionId: 'parent-001' },
          }),
          makeLine(ids.crlf, 'system', {
            subtype: 'session_source',
            systemPayload: { sourceType: 'channel', sourceId: 'chan-1' },
          }),
          makeLine(ids.crlf, 'user', {
            message: { role: 'user', parts: [{ text: 'CRLF prompt' }] },
          }),
          makeLine(ids.crlf, 'system', {
            subtype: 'custom_title',
            systemPayload: { customTitle: '自动标题', titleSource: 'auto' },
          }),
          makeLine(ids.crlf, 'system', {
            subtype: 'custom_title',
            systemPayload: { customTitle: '手动标题 "引号" \\斜杠' },
          }),
        ].join('\r\n'),
        baseTime + 14_000,
      );

      // 2. Unicode + emoji surrogate pairs exceeding 200 code points
      const longEmojiPrompt = '🚀中文测试'.repeat(60);
      writeSession(
        ids.unicode,
        [
          makeLine(ids.unicode, 'system', {
            subtype: 'session_source',
            systemPayload: { sourceType: 'default' },
          }),
          makeLine(ids.unicode, 'user', {
            message: { role: 'user', parts: [{ text: longEmojiPrompt }] },
          }),
          makeLine(ids.unicode, 'system', {
            subtype: 'custom_title',
            systemPayload: {
              customTitle: '🔥表情标题🎉',
              titleSource: 'manual',
            },
          }),
        ].join('\n'),
        baseTime + 13_000,
      );

      // 3. 55 KiB memory_catalog_snapshot at line 4 (stays fast path on both!)
      writeSession(
        ids.memSnap,
        [
          makeLine(ids.memSnap, 'system', {
            subtype: 'session_source',
            systemPayload: { sourceType: 'default' },
          }),
          makeLine(ids.memSnap, 'user', {
            message: { role: 'user', parts: [{ text: 'Snapshot fast path' }] },
          }),
          makeLine(ids.memSnap, 'system', {
            subtype: 'memory_catalog_snapshot',
            padding: 'm'.repeat(55 * 1024),
          }),
          makeLine(ids.memSnap, 'assistant', {
            padding: 'a'.repeat(25 * 1024),
          }),
        ].join('\n'),
        baseTime + 12_000,
      );

      // 4. First user has displayText: "" (must skip to second user's displayText)
      writeSession(
        ids.displayEmpty,
        [
          makeLine(ids.displayEmpty, 'user', {
            systemPayload: { displayText: '' },
            message: { role: 'user', parts: [{ text: 'should-not-use' }] },
          }),
          makeLine(ids.displayEmpty, 'user', {
            systemPayload: { displayText: 'second-user-display' },
            message: { role: 'user', parts: [{ text: 'ignored-part' }] },
          }),
        ].join('\n'),
        baseTime + 11_000,
      );

      // 5. Legacy empty sourceType followed by tail session_source
      writeSession(
        ids.legacyEmptySource,
        [
          makeLine(ids.legacyEmptySource, 'user', {
            message: { role: 'user', parts: [{ text: 'Legacy source' }] },
          }),
          makeLine(ids.legacyEmptySource, 'system', {
            subtype: 'session_source',
            systemPayload: { sourceType: '', sourceId: 'old-id' },
          }),
          makeLine(ids.legacyEmptySource, 'system', {
            subtype: 'session_source',
            systemPayload: { sourceType: 'channel', sourceId: 'new-id' },
          }),
        ].join('\n'),
        baseTime + 10_000,
      );

      // 6. Long >128 KiB file with head title and boundary-aligned tail source
      const tailSource = `${makeLine(ids.longTailSource, 'system', {
        subtype: 'session_source',
        systemPayload: { sourceType: 'channel', sourceId: 'tail-chan' },
      })}\n`;
      const emptyTail = `${makeLine(ids.longTailSource, 'assistant', { padding: '' })}\n`;
      const padLen = 64 * 1024 - Buffer.byteLength(tailSource + emptyTail);
      const tail =
        tailSource +
        makeLine(ids.longTailSource, 'assistant', {
          padding: 'x'.repeat(padLen),
        }) +
        '\n';
      writeSession(
        ids.longTailSource,
        [
          makeLine(ids.longTailSource, 'user', {
            message: { role: 'user', parts: [{ text: 'Long transcript' }] },
          }),
          makeLine(ids.longTailSource, 'system', {
            subtype: 'custom_title',
            systemPayload: { customTitle: '头部标题', titleSource: 'manual' },
          }),
          ...Array(8).fill(makeLine(ids.longTailSource, 'assistant')),
          makeLine(ids.longTailSource, 'assistant', {
            padding: 'z'.repeat(130 * 1024),
          }),
          tail,
        ].join('\n'),
        baseTime + 9_000,
      );

      // 7. Assistant-only transcript backed by .title.json sidecar
      writeSession(
        ids.sidecarOnly,
        makeLine(ids.sidecarOnly, 'assistant'),
        baseTime + 8_000,
      );
      writeSessionTitleSidecar(
        sessionTitleSidecarPath(chatsDir, ids.sidecarOnly),
        '侧车恢复标题',
        'manual',
      );

      // 8. Glued `}{` line -> fallback
      writeSession(
        ids.glued,
        makeLine(ids.glued, 'user', {
          message: { role: 'user', parts: [{ text: 'Glued prompt' }] },
        }) +
          makeLine(ids.glued, 'system', {
            subtype: 'custom_title',
            systemPayload: { customTitle: '粘连恢复标题' },
          }),
        baseTime + 7_000,
      );

      // 9. Managed header -> fallback
      writeSession(
        ids.managedHeader,
        [
          makeLine(ids.managedHeader, 'system', {
            subtype: 'managed_session_header_v1',
          }),
          makeLine(ids.managedHeader, 'user', {
            message: { role: 'user', parts: [{ text: 'Managed header' }] },
          }),
        ].join('\n'),
        baseTime + 6_000,
      );

      // 10. Managed execution engine owner -> fallback
      writeSession(
        ids.managedOwner,
        [
          makeLine(ids.managedOwner, 'system', {
            subtype: 'session_execution_engine',
            systemPayload: { engine: 'managed' },
          }),
          makeLine(ids.managedOwner, 'user', {
            message: { role: 'user', parts: [{ text: 'Managed owner' }] },
          }),
        ].join('\n'),
        baseTime + 5_000,
      );

      // 11. Oversized first line (>64 KiB) -> fallback
      writeSession(
        ids.longFirstLine,
        [
          makeLine(ids.longFirstLine, 'user', {
            message: { role: 'user', parts: [{ text: '字'.repeat(30_000) }] },
          }),
          makeLine(ids.longFirstLine, 'system', {
            subtype: 'custom_title',
            systemPayload: { customTitle: '超长首行' },
          }),
        ].join('\n'),
        baseTime + 4_000,
      );

      // 12. Another project's session -> filtered out by TS project ownership
      writeSession(
        ids.otherProject,
        makeLine(
          ids.otherProject,
          'user',
          { message: { role: 'user', parts: [{ text: 'Other project' }] } },
          otherRoot,
        ),
        baseTime + 3_000,
      );

      // 13 & 14. Equal mtime tie-break pair
      writeSession(
        ids.tieA,
        makeLine(ids.tieA, 'user', {
          message: { role: 'user', parts: [{ text: 'Tie A' }] },
        }),
        baseTime + 2_000,
      );
      writeSession(
        ids.tieB,
        makeLine(ids.tieB, 'user', {
          message: { role: 'user', parts: [{ text: 'Tie B' }] },
        }),
        baseTime + 2_000,
      );

      // 15. Symlink outside chatsDir -> skipped without fallback on Unix
      if (process.platform !== 'win32') {
        const outside = path.join(root, 'outside.jsonl');
        const symId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
        fs.writeFileSync(
          outside,
          makeLine(symId, 'user', {
            message: { role: 'user', parts: [{ text: 'Symlink target' }] },
          }),
        );
        fs.symlinkSync(outside, path.join(chatsDir, `${symId}.jsonl`));
      }

      const jsFull = await listWithMode(false, { size: 100 });
      const rustFull = await listWithMode(true, { size: 100 });
      expect(rustFull).toEqual(jsFull);
      // Only the 4 expected fallback shapes (glued, managedHeader, managedOwner, longFirstLine)
      expect(rustFull.catalogReadFallbacks).toBe(4);
      expect(rustFull.items).toHaveLength(13);

      // Verify excludeSourceTypes parity
      const jsFiltered = await listWithMode(false, {
        size: 100,
        excludeSourceTypes: ['channel'],
      });
      const rustFiltered = await listWithMode(true, {
        size: 100,
        excludeSourceTypes: ['channel'],
      });
      expect(rustFiltered).toEqual(jsFiltered);

      // Verify paginated cursor traversal including equal-mtime tie group
      const rustPagedIds: string[] = [];
      let cursor: number | string | undefined;
      for (;;) {
        const page = await listWithMode(true, { size: 3, cursor });
        rustPagedIds.push(...page.items.map((item) => item.sessionId));
        cursor = page.nextCursor;
        if (!page.hasMore || cursor === undefined) break;
      }
      expect(rustPagedIds).toEqual(jsFull.items.map((item) => item.sessionId));
    });

    it('matches JS output for listAllProjectSessionIds', async () => {
      const own1 = '11111111-1111-4111-8111-111111111111';
      const ownLong = '22222222-2222-4222-8222-222222222222';
      const other = '33333333-3333-4333-8333-333333333333';
      const empty = '44444444-4444-4444-8444-444444444444';

      writeSession(
        own1,
        makeLine(own1, 'user', {
          message: { role: 'user', parts: [{ text: 'hi' }] },
        }),
        1_760_000_001_000,
      );
      writeSession(
        ownLong,
        makeLine(ownLong, 'user', {
          message: { role: 'user', parts: [{ text: '长'.repeat(30_000) }] },
        }),
        1_760_000_002_000,
      );
      writeSession(
        other,
        makeLine(
          other,
          'user',
          { message: { role: 'user', parts: [{ text: 'other' }] } },
          otherRoot,
        ),
        1_760_000_003_000,
      );
      writeSession(empty, '', 1_760_000_004_000);

      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '1');
      const jsIds = await service.listAllProjectSessionIds('active');

      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
      vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', '0');
      const rustIds = await service.listAllProjectSessionIds('active');

      expect(rustIds).toEqual(jsIds);
      expect(rustIds).toEqual([own1, ownLong]);
    });

    it('propagates exact AbortSignal reason and falls back cleanly when binary fails', async () => {
      const id = '11111111-1111-4111-8111-111111111111';
      writeSession(
        id,
        makeLine(id, 'user', {
          message: { role: 'user', parts: [{ text: 'ok' }] },
        }),
        1_760_000_001_000,
      );

      const controller = new AbortController();
      const reason = new Error('caller aborted rust scan');
      controller.abort(reason);
      await expect(
        listWithMode(true, { signal: controller.signal }),
      ).rejects.toBe(reason);

      // Pointing QWEN_SESSION_SCAN_BIN to a broken path falls back cleanly to JS
      vi.stubEnv('QWEN_SESSION_SCAN_BIN', '/nonexistent/broken-scanner');
      const fallbackResult = await listWithMode(true);
      expect(fallbackResult.items).toHaveLength(1);
      expect(fallbackResult.items[0]?.sessionId).toBe(id);
    });

    it('matches JS with zero fallbacks on ordinary sessions containing large early snapshots without session_source (#19307)', async () => {
      const base = 1_760_050_000_000;
      const ids = {
        singleAttrSnap: '31111111-1111-4111-8111-111111111101',
        comboSnaps: '31111111-1111-4111-8111-111111111102',
        fitsAttrSnap: '31111111-1111-4111-8111-111111111103',
        postSnapSource: '31111111-1111-4111-8111-111111111104',
        promptAfterSnap: '31111111-1111-4111-8111-111111111105',
        utf8ChunkCross: '31111111-1111-4111-8111-111111111106',
        over1MiBSnap: '31111111-1111-4111-8111-111111111107',
        gluedPostSnap: '31111111-1111-4111-8111-111111111108',
        foreignMalformed: '31111111-1111-4111-8111-111111111109',
        lateParentSeam: '31111111-1111-4111-8111-111111111110',
        lateParentPastCap: '31111111-1111-4111-8111-111111111111',
        over1MiBNoSource: '31111111-1111-4111-8111-111111111112',
        multiFragment200k: '31111111-1111-4111-8111-111111111113',
        fitsGluedPostSnap: '31111111-1111-4111-8111-111111111114',
      };

      // 1. Real issue #19307 shape: parent_session + head title + prompt + 115 KiB
      // attribution_snapshot + mid-file title (must NOT override head 64 KiB title)
      // + 50 KiB memory_catalog_snapshot + large tail with no title/source.
      writeSession(
        ids.singleAttrSnap,
        [
          makeLine(ids.singleAttrSnap, 'system', {
            subtype: 'parent_session',
            systemPayload: { parentSessionId: 'parent-a' },
          }),
          makeLine(ids.singleAttrSnap, 'system', {
            subtype: 'custom_title',
            systemPayload: {
              customTitle: '首 64KiB 标题',
              titleSource: 'manual',
            },
          }),
          makeLine(ids.singleAttrSnap, 'system', {
            subtype: 'session_approval_mode',
          }),
          makeLine(ids.singleAttrSnap, 'user', {
            message: {
              role: 'user',
              parts: [{ text: 'Large attribution prompt' }],
            },
          }),
          makeLine(ids.singleAttrSnap, 'system', {
            subtype: 'file_history_snapshot',
          }),
          makeLine(ids.singleAttrSnap, 'system', {
            subtype: 'attribution_snapshot',
            systemPayload: { snapshot: 'a'.repeat(115 * 1024) },
          }),
          makeLine(ids.singleAttrSnap, 'system', {
            subtype: 'custom_title',
            systemPayload: { customTitle: '中部标题', titleSource: 'auto' },
          }),
          makeLine(ids.singleAttrSnap, 'system', {
            subtype: 'memory_catalog_snapshot',
            padding: 'm'.repeat(50 * 1024),
          }),
          makeLine(ids.singleAttrSnap, 'assistant', {
            padding: 'x'.repeat(70 * 1024),
          }),
          makeLine(ids.singleAttrSnap, 'assistant', {
            padding: 'y'.repeat(10 * 1024),
          }),
        ].join('\n') + '\n',
        base + 9_000,
      );

      // 2. Cumulative 50 KiB attribution_snapshot + 73 KiB memory_catalog_snapshot
      writeSession(
        ids.comboSnaps,
        [
          makeLine(ids.comboSnaps, 'system', {
            subtype: 'parent_session',
            systemPayload: { parentSessionId: 'parent-b' },
          }),
          makeLine(ids.comboSnaps, 'user', {
            message: {
              role: 'user',
              parts: [{ text: 'Combo snapshots prompt' }],
            },
          }),
          makeLine(ids.comboSnaps, 'system', {
            subtype: 'attribution_snapshot',
            systemPayload: { snapshot: 'a'.repeat(50 * 1024) },
          }),
          makeLine(ids.comboSnaps, 'system', {
            subtype: 'permission_context_snapshot',
            padding: 'p'.repeat(1024),
          }),
          makeLine(ids.comboSnaps, 'system', {
            subtype: 'memory_catalog_snapshot',
            padding: 'm'.repeat(73 * 1024),
          }),
          makeLine(ids.comboSnaps, 'assistant', {
            padding: 'z'.repeat(20 * 1024),
          }),
        ].join('\n') + '\n',
        base + 8_000,
      );

      // 3. `fits` range (64 KiB < size <= 128 KiB) with no trailing newline,
      // placing custom_title strictly inside the first 64 KiB (and strictly
      // outside the last 64 KiB tail) and parent_session + user prompt strictly
      // AFTER the 72 KiB snapshot so both the `fits` continuation and head-title
      // fallback are proven non-vacuously on both Rust and JS.
      const fitsHeadPrefix = [
        makeLine(ids.fitsAttrSnap, 'system', {
          subtype: 'session_approval_mode',
        }),
        makeLine(ids.fitsAttrSnap, 'system', {
          subtype: 'custom_title',
          systemPayload: {
            customTitle: 'fits 首 64KiB 标题',
            titleSource: 'manual',
          },
        }),
      ].join('\n');
      const fitsBody = [
        fitsHeadPrefix,
        makeLine(ids.fitsAttrSnap, 'system', {
          subtype: 'attribution_snapshot',
          systemPayload: { snapshot: 'f'.repeat(72 * 1024) },
        }),
        makeLine(ids.fitsAttrSnap, 'system', {
          subtype: 'parent_session',
          systemPayload: { parentSessionId: 'fits-parent' },
        }),
        makeLine(ids.fitsAttrSnap, 'user', {
          message: { role: 'user', parts: [{ text: 'Fits range prompt' }] },
        }),
        makeLine(ids.fitsAttrSnap, 'system', {
          subtype: 'session_source',
          systemPayload: { sourceType: 'channel', sourceId: 'fits-chan' },
        }),
      ].join('\n');
      const fitsSize = Buffer.byteLength(fitsBody);
      expect(fitsSize).toBeGreaterThan(64 * 1024);
      expect(fitsSize).toBeLessThanOrEqual(128 * 1024);
      expect(fitsSize - 64 * 1024).toBeGreaterThan(
        Buffer.byteLength(fitsHeadPrefix),
      );
      writeSession(ids.fitsAttrSnap, fitsBody, base + 7_000);

      // 4. Post-snapshot session_source and parent_session past 100 KiB
      writeSession(
        ids.postSnapSource,
        [
          makeLine(ids.postSnapSource, 'user', {
            message: { role: 'user', parts: [{ text: 'Post-snap source' }] },
          }),
          makeLine(ids.postSnapSource, 'system', {
            subtype: 'attribution_snapshot',
            systemPayload: { snapshot: 's'.repeat(100 * 1024) },
          }),
          makeLine(ids.postSnapSource, 'system', {
            subtype: 'parent_session',
            systemPayload: { parentSessionId: 'late-parent' },
          }),
          makeLine(ids.postSnapSource, 'system', {
            subtype: 'session_source',
            systemPayload: { sourceType: 'channel', sourceId: 'late-chan' },
          }),
          makeLine(ids.postSnapSource, 'assistant', {
            padding: 't'.repeat(70 * 1024),
          }),
        ].join('\n') + '\n',
        base + 6_000,
      );

      // 5. Large snapshot BEFORE first user prompt (line 1 snapshot, line 2 prompt)
      writeSession(
        ids.promptAfterSnap,
        [
          makeLine(ids.promptAfterSnap, 'system', {
            subtype: 'parent_session',
            systemPayload: { parentSessionId: 'parent-before-prompt' },
          }),
          makeLine(ids.promptAfterSnap, 'system', {
            subtype: 'attribution_snapshot',
            systemPayload: { snapshot: 'b'.repeat(95 * 1024) },
          }),
          makeLine(ids.promptAfterSnap, 'user', {
            message: {
              role: 'user',
              parts: [{ text: 'Prompt after snapshot' }],
            },
          }),
          makeLine(ids.promptAfterSnap, 'assistant', {
            padding: 'c'.repeat(70 * 1024),
          }),
        ].join('\n') + '\n',
        base + 5_000,
      );

      // 6. Multi-byte UTF-8 straddling the 64 KiB continuation boundary inside
      // the extracted prompt itself (plus a second snapshot crossing 128 KiB).
      // Derive u1's snapshot length from templates so this stays positive even
      // on hosts with very long TMPDIR paths.
      const u0 = makeLine(ids.utf8ChunkCross, 'system', {
        subtype: 'parent_session',
        systemPayload: { parentSessionId: 'parent-utf8-cross' },
      });
      const u1Template = makeLine(ids.utf8ChunkCross, 'system', {
        subtype: 'attribution_snapshot',
        systemPayload: { snapshot: '' },
      });
      const u2Template = makeLine(ids.utf8ChunkCross, 'user', {
        padding: '',
        message: { role: 'user', parts: [{ text: '中文边界🎉' }] },
      });
      const u2TextOffset = Buffer.byteLength(
        u2Template.slice(0, u2Template.indexOf('中文边界🎉')),
      );
      const u2Pad = 256;
      const u1SnapLen =
        64 * 1024 -
        Buffer.byteLength(`${u0}\n${u1Template}\n`) -
        u2TextOffset -
        u2Pad -
        1;
      expect(u1SnapLen).toBeGreaterThan(0);
      const u1 = makeLine(ids.utf8ChunkCross, 'system', {
        subtype: 'attribution_snapshot',
        systemPayload: { snapshot: 'a'.repeat(u1SnapLen) },
      });
      const u2 = makeLine(ids.utf8ChunkCross, 'user', {
        padding: 'q'.repeat(u2Pad),
        message: {
          role: 'user',
          parts: [{ text: '中文边界🎉' }],
        },
      });
      const u3 = makeLine(ids.utf8ChunkCross, 'system', {
        subtype: 'memory_catalog_snapshot',
        padding: 'm'.repeat(70 * 1024),
      });
      const u4 = makeLine(ids.utf8ChunkCross, 'assistant', {
        padding: 'd'.repeat(70 * 1024),
      });
      const utf8Raw = Buffer.from([u0, u1, u2, u3, u4].join('\n') + '\n');
      expect(utf8Raw[64 * 1024 - 1]).toBe(0xe4);
      expect(utf8Raw[64 * 1024]).toBe(0xb8);
      expect(utf8Raw[64 * 1024 + 1]).toBe(0xad);
      writeSession(ids.utf8ChunkCross, utf8Raw.toString('utf8'), base + 4_000);

      // 7. Snapshot exceeding 1 MiB cap without session_source -> fallback on both
      writeSession(
        ids.over1MiBSnap,
        [
          makeLine(ids.over1MiBSnap, 'user', {
            message: { role: 'user', parts: [{ text: 'Over 1 MiB snapshot' }] },
          }),
          makeLine(ids.over1MiBSnap, 'system', {
            subtype: 'attribution_snapshot',
            systemPayload: { snapshot: 'o'.repeat(1050 * 1024) },
          }),
          makeLine(ids.over1MiBSnap, 'system', {
            subtype: 'session_source',
            systemPayload: { sourceType: 'channel', sourceId: 'over-cap' },
          }),
          makeLine(ids.over1MiBSnap, 'assistant', {
            padding: 'e'.repeat(70 * 1024),
          }),
        ].join('\n') + '\n',
        base + 3_000,
      );

      // 8. Glued `}{` record attached to a 90 KiB snapshot -> fallback on both
      writeSession(
        ids.gluedPostSnap,
        [
          makeLine(ids.gluedPostSnap, 'user', {
            message: { role: 'user', parts: [{ text: 'Glued post-snap' }] },
          }),
          makeLine(ids.gluedPostSnap, 'system', {
            subtype: 'attribution_snapshot',
            systemPayload: { snapshot: 'g'.repeat(90 * 1024) },
          }) +
            makeLine(ids.gluedPostSnap, 'system', {
              subtype: 'session_source',
              systemPayload: { sourceType: 'channel', sourceId: 'glued-chan' },
            }),
          makeLine(ids.gluedPostSnap, 'assistant', {
            padding: 'h'.repeat(70 * 1024),
          }),
        ].join('\n') + '\n',
        base + 2_000,
      );

      // 9. Foreign-project session with 90 KiB snapshot + malformed line 2 ->
      // both Rust and JS escalate to fallback before project filtering, so
      // catalogReadFallbacks matches identically.
      writeSession(
        ids.foreignMalformed,
        [
          makeLine(
            ids.foreignMalformed,
            'user',
            { message: { role: 'user', parts: [{ text: 'Foreign' }] } },
            otherRoot,
          ),
          makeLine(
            ids.foreignMalformed,
            'system',
            {
              subtype: 'attribution_snapshot',
              systemPayload: { snapshot: 'x'.repeat(90 * 1024) },
            },
            otherRoot,
          ),
          '{not valid json',
          makeLine(ids.foreignMalformed, 'assistant', {
            padding: 'y'.repeat(70 * 1024),
          }),
        ].join('\n') + '\n',
        base + 1_000,
      );

      // 10. `session_source` ends right at the 128 KiB chunk seam and
      // `parent_session` starts on byte 131072 (chunk 2) -> continuation must
      // NOT break early on prompt+sourceType; both tracks keep `late-parent`
      // with 0 fallbacks.
      const s0 = makeLine(ids.lateParentSeam, 'user', {
        message: { role: 'user', parts: [{ text: 'Late parent chunk seam' }] },
      });
      const s2 = makeLine(ids.lateParentSeam, 'system', {
        subtype: 'session_source',
        systemPayload: { sourceType: 'channel', sourceId: 'seam-chan' },
      });
      const s3 = makeLine(ids.lateParentSeam, 'system', {
        subtype: 'parent_session',
        systemPayload: { parentSessionId: 'seam-parent' },
      });
      const s4 = makeLine(ids.lateParentSeam, 'assistant', {
        padding: 'z'.repeat(70 * 1024),
      });
      const seamTemplate = makeLine(ids.lateParentSeam, 'system', {
        subtype: 'attribution_snapshot',
        systemPayload: { snapshot: '' },
      });
      const seamPad =
        128 * 1024 - Buffer.byteLength(`${s0}\n${seamTemplate}\n${s2}\n`);
      expect(seamPad).toBeGreaterThan(64 * 1024);
      const s1 = makeLine(ids.lateParentSeam, 'system', {
        subtype: 'attribution_snapshot',
        systemPayload: { snapshot: 's'.repeat(seamPad) },
      });
      const seamPrefix = `${s0}\n${s1}\n${s2}\n`;
      expect(Buffer.byteLength(seamPrefix)).toBe(128 * 1024);
      writeSession(
        ids.lateParentSeam,
        `${seamPrefix}${s3}\n${s4}\n`,
        base + 900,
      );

      // 11. `session_source` resolved inside chunk 1, then a >1 MiB snapshot
      // pushes `parent_session` past the 1 MiB cap -> both tracks fall back so
      // `past-cap-parent` is preserved.
      writeSession(
        ids.lateParentPastCap,
        [
          makeLine(ids.lateParentPastCap, 'user', {
            message: {
              role: 'user',
              parts: [{ text: 'Late parent past cap' }],
            },
          }),
          makeLine(ids.lateParentPastCap, 'system', {
            subtype: 'attribution_snapshot',
            systemPayload: { snapshot: 'a'.repeat(100 * 1024) },
          }),
          makeLine(ids.lateParentPastCap, 'system', {
            subtype: 'session_source',
            systemPayload: { sourceType: 'channel', sourceId: 'cap-chan' },
          }),
          makeLine(ids.lateParentPastCap, 'system', {
            subtype: 'memory_catalog_snapshot',
            padding: 'm'.repeat(1050 * 1024),
          }),
          makeLine(ids.lateParentPastCap, 'system', {
            subtype: 'parent_session',
            systemPayload: { parentSessionId: 'past-cap-parent' },
          }),
          makeLine(ids.lateParentPastCap, 'assistant', {
            padding: 'p'.repeat(70 * 1024),
          }),
        ].join('\n') + '\n',
        base + 800,
      );

      // 12. >1 MiB snapshot with genuinely no session_source anywhere -> fallback
      writeSession(
        ids.over1MiBNoSource,
        [
          makeLine(ids.over1MiBNoSource, 'user', {
            message: {
              role: 'user',
              parts: [{ text: 'Over 1 MiB no source' }],
            },
          }),
          makeLine(ids.over1MiBNoSource, 'system', {
            subtype: 'attribution_snapshot',
            systemPayload: { snapshot: 'n'.repeat(1050 * 1024) },
          }),
          makeLine(ids.over1MiBNoSource, 'assistant', {
            padding: 'q'.repeat(70 * 1024),
          }),
        ].join('\n') + '\n',
        base + 700,
      );

      // 13. Single ~200 KiB record spanning 3+ 64 KiB chunks (forces multi-fragment
      // pendingParts / pending_len accumulation before terminating newline) ->
      // stays on fast path with 0 fallbacks and recovers trailing metadata.
      writeSession(
        ids.multiFragment200k,
        [
          makeLine(ids.multiFragment200k, 'user', {
            message: {
              role: 'user',
              parts: [{ text: 'Multi-fragment 200 KiB record' }],
            },
          }),
          makeLine(ids.multiFragment200k, 'system', {
            subtype: 'attribution_snapshot',
            systemPayload: { snapshot: 'm'.repeat(200 * 1024) },
          }),
          makeLine(ids.multiFragment200k, 'system', {
            subtype: 'parent_session',
            systemPayload: { parentSessionId: 'multi-frag-parent' },
          }),
          makeLine(ids.multiFragment200k, 'system', {
            subtype: 'session_source',
            systemPayload: { sourceType: 'channel', sourceId: 'multi-frag' },
          }),
          makeLine(ids.multiFragment200k, 'assistant', {
            padding: 'r'.repeat(70 * 1024),
          }),
        ].join('\n') + '\n',
        base + 600,
      );

      // 14. `fits` range (64 KiB < size <= 128 KiB) with a glued `}{` record
      // in the 64-128 KiB remainder -> both Rust and JS fall back and recover
      // the glued parent_session and session_source.
      const fitsGluedBody = [
        makeLine(ids.fitsGluedPostSnap, 'user', {
          message: {
            role: 'user',
            parts: [{ text: 'Fits glued post-snap' }],
          },
        }),
        makeLine(ids.fitsGluedPostSnap, 'system', {
          subtype: 'attribution_snapshot',
          systemPayload: { snapshot: 'g'.repeat(72 * 1024) },
        }) +
          makeLine(ids.fitsGluedPostSnap, 'system', {
            subtype: 'parent_session',
            systemPayload: { parentSessionId: 'fits-glued-parent' },
          }) +
          makeLine(ids.fitsGluedPostSnap, 'system', {
            subtype: 'session_source',
            systemPayload: {
              sourceType: 'channel',
              sourceId: 'fits-glued-chan',
            },
          }),
      ].join('\n');
      expect(Buffer.byteLength(fitsGluedBody)).toBeGreaterThan(64 * 1024);
      expect(Buffer.byteLength(fitsGluedBody)).toBeLessThanOrEqual(128 * 1024);
      writeSession(ids.fitsGluedPostSnap, fitsGluedBody, base + 500);

      const jsRes = await listWithMode(false, { size: 100 });
      const rustRes = await listWithMode(true, { size: 100 });
      const baseline = await service.listSessions({ size: 100 });

      expect(rustRes).toEqual(jsRes);
      // Only over1MiBSnap, gluedPostSnap, foreignMalformed, lateParentPastCap,
      // over1MiBNoSource, and fitsGluedPostSnap fall back (6 total); all 8
      // ordinary large-snapshot sessions stay on the fast path with 0 fallbacks.
      expect(rustRes.catalogReadFallbacks).toBe(6);
      expect(rustRes.items).toHaveLength(13);
      expect(
        rustRes.items.map((item) => ({ ...item, goalObjective: undefined })),
      ).toEqual(
        baseline.items.map((item) => ({ ...item, goalObjective: undefined })),
      );

      const byId = new Map(rustRes.items.map((item) => [item.sessionId, item]));
      expect(byId.get(ids.singleAttrSnap)).toMatchObject({
        prompt: 'Large attribution prompt',
        parentSessionId: 'parent-a',
        customTitle: '首 64KiB 标题',
        titleSource: 'manual',
      });
      expect(byId.get(ids.comboSnaps)).toMatchObject({
        prompt: 'Combo snapshots prompt',
        parentSessionId: 'parent-b',
      });
      expect(byId.get(ids.fitsAttrSnap)).toMatchObject({
        prompt: 'Fits range prompt',
        parentSessionId: 'fits-parent',
        customTitle: 'fits 首 64KiB 标题',
        titleSource: 'manual',
        sourceType: 'channel',
        sourceId: 'fits-chan',
      });
      expect(byId.get(ids.postSnapSource)).toMatchObject({
        prompt: 'Post-snap source',
        parentSessionId: 'late-parent',
        sourceType: 'channel',
        sourceId: 'late-chan',
      });
      expect(byId.get(ids.promptAfterSnap)).toMatchObject({
        prompt: 'Prompt after snapshot',
        parentSessionId: 'parent-before-prompt',
      });
      expect(byId.get(ids.utf8ChunkCross)).toMatchObject({
        prompt: '中文边界🎉',
        parentSessionId: 'parent-utf8-cross',
      });
      expect(byId.get(ids.over1MiBSnap)).toMatchObject({
        sourceType: 'channel',
        sourceId: 'over-cap',
      });
      expect(byId.get(ids.gluedPostSnap)).toMatchObject({
        sourceType: 'channel',
        sourceId: 'glued-chan',
      });
      expect(byId.get(ids.lateParentSeam)).toMatchObject({
        prompt: 'Late parent chunk seam',
        sourceType: 'channel',
        sourceId: 'seam-chan',
        parentSessionId: 'seam-parent',
      });
      expect(byId.get(ids.lateParentPastCap)).toMatchObject({
        prompt: 'Late parent past cap',
        sourceType: 'channel',
        sourceId: 'cap-chan',
        parentSessionId: 'past-cap-parent',
      });
      expect(byId.get(ids.over1MiBNoSource)).toMatchObject({
        prompt: 'Over 1 MiB no source',
      });
      expect(byId.get(ids.over1MiBNoSource)?.sourceType).toBeUndefined();
      expect(byId.get(ids.multiFragment200k)).toMatchObject({
        prompt: 'Multi-fragment 200 KiB record',
        parentSessionId: 'multi-frag-parent',
        sourceType: 'channel',
        sourceId: 'multi-frag',
      });
      expect(byId.get(ids.fitsGluedPostSnap)).toMatchObject({
        prompt: 'Fits glued post-snap',
        parentSessionId: 'fits-glued-parent',
        sourceType: 'channel',
        sourceId: 'fits-glued-chan',
      });
    });

    it('matches JS on adversarial records, non-regular files, deep nesting, BOM, and UTF-8 64 KiB boundaries', async () => {
      const base = 1_760_100_000_000;
      const ids = {
        inlineThenText: '21111111-1111-4111-8111-111111111101',
        escapedTitleSource: '21111111-1111-4111-8111-111111111102',
        utf8Boundary: '21111111-1111-4111-8111-111111111103',
        deepNested: '21111111-1111-4111-8111-111111111104',
        bomPrefix: '21111111-1111-4111-8111-111111111105',
        crOnly: '21111111-1111-4111-8111-111111111106',
        nulAndLineSep: '21111111-1111-4111-8111-111111111107',
        dirSession: '21111111-1111-4111-8111-111111111108',
        fifoSession: '21111111-1111-4111-8111-111111111109',
      };

      // Non-text first part followed by text part
      writeSession(
        ids.inlineThenText,
        `${makeLine(ids.inlineThenText, 'user', {
          message: {
            role: 'user',
            parts: [
              { inlineData: { mimeType: 'image/png', data: 'AA==' } },
              { text: 'from part 1' },
            ],
          },
        })}\n`,
        base + 1_000,
      );

      // Escaped `"titleSource":"auto"` inside customTitle value
      writeSession(
        ids.escapedTitleSource,
        `${makeLine(ids.escapedTitleSource, 'user', {
          message: { role: 'user', parts: [{ text: 'escaped title' }] },
        })}\n${makeLine(ids.escapedTitleSource, 'system', {
          subtype: 'custom_title',
          systemPayload: {
            customTitle: 'say "titleSource":"auto"',
            titleSource: 'manual',
          },
        })}\n`,
        base + 2_000,
      );

      // Multi-byte UTF-8 CJK character straddling byte 65535..65537
      const l0 = makeLine(ids.utf8Boundary, 'system', {
        subtype: 'session_source',
        systemPayload: { sourceType: 'default' },
      });
      const l1 = makeLine(ids.utf8Boundary, 'user', {
        message: { role: 'user', parts: [{ text: 'utf8 boundary' }] },
      });
      const padLen = Math.max(
        1,
        65_535 - Buffer.byteLength(`${l0}\n${l1}\n`) - 20,
      );
      const l2 = makeLine(ids.utf8Boundary, 'assistant', {
        padding: `${'a'.repeat(padLen)}${'中'.repeat(500)}`,
      });
      writeSession(
        ids.utf8Boundary,
        `${[l0, l1, l2].join('\n')}\n`,
        base + 3_000,
      );

      // 400-deep nested array -> Rust depth guard falls back cleanly without stack overflow
      writeSession(
        ids.deepNested,
        `{"type":"user","cwd":${JSON.stringify(root)},"sessionId":"${ids.deepNested}","timestamp":"2026-12-03T00:00:00.000Z","deep":${'['.repeat(400)}0${']'.repeat(400)},"message":{"role":"user","parts":[{"text":"deep ok"}]}}\n`,
        base + 4_000,
      );

      // UTF-8 BOM prefix -> Rust falls back cleanly and matches JS
      const bomPath = path.join(chatsDir, `${ids.bomPrefix}.jsonl`);
      fs.writeFileSync(
        bomPath,
        Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          Buffer.from(
            `${makeLine(ids.bomPrefix, 'user', {
              message: { role: 'user', parts: [{ text: 'bom ok' }] },
            })}\n`,
          ),
        ]),
      );
      const bomSec = (base + 5_000) / 1000;
      fs.utimesSync(bomPath, bomSec, bomSec);

      // CR-only line endings
      writeSession(
        ids.crOnly,
        `${makeLine(ids.crOnly, 'user', {
          message: { role: 'user', parts: [{ text: 'cr only' }] },
        })}\r${makeLine(ids.crOnly, 'assistant')}\r`,
        base + 6_000,
      );

      // NUL byte and Unicode line/paragraph separators
      writeSession(
        ids.nulAndLineSep,
        `${makeLine(ids.nulAndLineSep, 'user', {
          message: {
            role: 'user',
            parts: [{ text: 'hello\u0000world\u2028line\u2029sep' }],
          },
        })}\n${makeLine(ids.nulAndLineSep, 'system', {
          subtype: 'custom_title',
          systemPayload: {
            customTitle: 't\u0000itle\u2028x',
            titleSource: 'manual',
          },
        })}\n`,
        base + 7_000,
      );

      // Directory and FIFO pretending to be session transcripts -> skipped cleanly without hanging
      fs.mkdirSync(path.join(chatsDir, `${ids.dirSession}.jsonl`));
      if (process.platform !== 'win32') {
        execFileSync('mkfifo', [
          path.join(chatsDir, `${ids.fifoSession}.jsonl`),
        ]);
      }

      const jsRes = await listWithMode(false, { size: 100 });
      const rustRes = await listWithMode(true, { size: 100 });
      expect(rustRes.items).toEqual(jsRes.items);
      expect(
        rustRes.items.find((i) => i.sessionId === ids.inlineThenText)?.prompt,
      ).toBe('from part 1');
      expect(
        rustRes.items.find((i) => i.sessionId === ids.escapedTitleSource)
          ?.titleSource,
      ).toBe('manual');
      expect(
        rustRes.items.find((i) => i.sessionId === ids.utf8Boundary)?.prompt,
      ).toBe('utf8 boundary');
      expect(
        rustRes.items.find((i) => i.sessionId === ids.deepNested)?.prompt,
      ).toBe('deep ok');
      expect(
        rustRes.items.find((i) => i.sessionId === ids.bomPrefix)?.prompt,
      ).toBe('bom ok');
      expect(
        rustRes.items.find((i) => i.sessionId === ids.crOnly)?.prompt,
      ).toBe('cr only');
      expect(
        rustRes.items.find((i) => i.sessionId === ids.nulAndLineSep)?.prompt,
      ).toBe('hello\u0000world\u2028line\u2029sep');
    });

    it.skipIf(process.platform === 'win32')(
      'delegates to JS pagination when Rust cap truncation splits an equal-mtime group, but stays on Rust when mtime decreases strictly',
      async () => {
        const lowerId = 'a0000000-0000-4000-8000-000000000001';
        const upperId = 'B0000000-0000-4000-8000-000000000001';
        const sameMtime = 1_760_500_000_000;
        writeSession(
          lowerId,
          makeLine(lowerId, 'user', {
            message: { role: 'user', parts: [{ text: 'lower-a' }] },
          }),
          sameMtime,
        );
        writeSession(
          upperId,
          makeLine(upperId, 'user', {
            message: { role: 'user', parts: [{ text: 'upper-B' }] },
          }),
          sameMtime,
        );

        // Stub binary emitting 10,001 entries where entries[9999] and entries[10000]
        // share the same mtimeMs (simulating 10,000 uppercase 'B*' + 1 lowercase 'a*').
        const tieBin = path.join(root, 'stub-tie-cap.mjs');
        fs.writeFileSync(
          tieBin,
          `#!${process.execPath}\nconst entries = [];\nfor (let i = 0; i < 10001; i++) {\n  const id = 'B' + String(i).padStart(7, '0') + '-0000-4000-8000-000000000000';\n  entries.push({ name: id + '.jsonl', mtimeMs: ${sameMtime}, status: 'ok', sessionId: id, cwd: ${JSON.stringify(root)}, startTime: '2026-12-03T00:00:00.000Z', promptText: 'stub-' + i });\n}\nprocess.stdout.write(JSON.stringify({ version: 1, truncated: true, entries }) + '\\n');\n`,
          { mode: 0o755 },
        );

        vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
        vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', '0');
        vi.stubEnv('QWEN_SESSION_SCAN_BIN', tieBin);
        const tieRes = await service.listSessions({
          forCatalog: true,
          size: 10_000,
        });
        // Equal-mtime cap split must fall back to JS, which reads disk in
        // localeCompare order ('a...' before 'B...'), never dropping lowercase 'a'.
        expect(tieRes.items.map((i) => i.sessionId)).toEqual([
          lowerId,
          upperId,
        ]);

        // Contrast: when entries[9999].mtimeMs > entries[10000].mtimeMs (strictly
        // decreasing mtime across the cap boundary), the top 10,000 set is order-invariant
        // and stays on the Rust fast track with hasMore=true.
        const strictBin = path.join(root, 'stub-strict-cap.mjs');
        fs.writeFileSync(
          strictBin,
          `#!${process.execPath}\nconst entries = [];\nfor (let i = 0; i < 10001; i++) {\n  const id = 'B' + String(i).padStart(7, '0') + '-0000-4000-8000-000000000000';\n  entries.push({ name: id + '.jsonl', mtimeMs: ${sameMtime} - (i === 10000 ? 1000 : 0), status: 'ok', sessionId: id, cwd: ${JSON.stringify(root)}, startTime: '2026-12-03T00:00:00.000Z', promptText: 'stub-' + i });\n}\nprocess.stdout.write(JSON.stringify({ version: 1, truncated: true, entries }) + '\\n');\n`,
          { mode: 0o755 },
        );
        vi.stubEnv('QWEN_SESSION_SCAN_BIN', strictBin);
        const strictRes = await service.listSessions({
          forCatalog: true,
          size: 5,
        });
        expect(strictRes.items).toHaveLength(5);
        expect(strictRes.items[0]?.prompt).toBe('stub-0');
        expect(strictRes.hasMore).toBe(true);
      },
    );

    it('matches JS on zero-byte transcripts, tail lone surrogates, missing timestamp, non-string gitBranch, duplicate sidecar versions, and refuses FIFO/symlink title sidecars', async () => {
      const base = 1_760_200_000_000;
      const ids = {
        noTimestamp: '31111111-1111-4111-8111-111111111101',
        nullBranch: '31111111-1111-4111-8111-111111111102',
        numBranch: '31111111-1111-4111-8111-111111111103',
        highSurrogate: '31111111-1111-4111-8111-111111111104',
        lowSurrogate: '31111111-1111-4111-8111-111111111105',
        dupVerReject: '31111111-1111-4111-8111-111111111106',
        dupVerAccept: '31111111-1111-4111-8111-111111111107',
        fifoSidecar: '31111111-1111-4111-8111-111111111108',
        symlinkSidecar: '31111111-1111-4111-8111-111111111109',
      };

      // 50 zero-byte transcripts: both Rust and JS must skip with 0 fallbacks.
      for (let i = 0; i < 50; i++) {
        const emptyId = `30000000-0000-4000-8000-00000000${i.toString(16).padStart(4, '0')}`;
        writeSession(emptyId, '', base + i);
      }

      // Missing timestamp -> undefined via fallback
      writeSession(
        ids.noTimestamp,
        `${JSON.stringify({
          type: 'user',
          uuid: 'u1',
          parentUuid: null,
          cwd: root,
          sessionId: ids.noTimestamp,
          message: { role: 'user', parts: [{ text: 'no ts' }] },
        })}\n`,
        base + 1_000,
      );

      // Non-string gitBranch: null and numeric 123 -> preserved via fallback
      writeSession(
        ids.nullBranch,
        `${JSON.stringify({
          type: 'user',
          uuid: 'u2',
          parentUuid: null,
          cwd: root,
          sessionId: ids.nullBranch,
          timestamp: '2026-12-03T00:00:00.000Z',
          gitBranch: null,
          message: { role: 'user', parts: [{ text: 'null branch' }] },
        })}\n`,
        base + 2_000,
      );
      writeSession(
        ids.numBranch,
        `${JSON.stringify({
          type: 'user',
          uuid: 'u3',
          parentUuid: null,
          cwd: root,
          sessionId: ids.numBranch,
          timestamp: '2026-12-03T00:00:00.000Z',
          gitBranch: 123,
          message: { role: 'user', parts: [{ text: 'num branch' }] },
        })}\n`,
        base + 3_000,
      );

      // Tail custom_title with lone high (\uD800) and lone low (\uDC00) surrogates
      writeSession(
        ids.highSurrogate,
        `${makeLine(ids.highSurrogate, 'user', {
          message: { role: 'user', parts: [{ text: 'hi sur' }] },
        })}\n{"type":"system","subtype":"custom_title","cwd":${JSON.stringify(root)},"sessionId":"${ids.highSurrogate}","timestamp":"2026-12-03T00:00:01.000Z","systemPayload":{"customTitle":"bad\\uD800title","titleSource":"manual"}}\n`,
        base + 4_000,
      );
      writeSession(
        ids.lowSurrogate,
        `${makeLine(ids.lowSurrogate, 'user', {
          message: { role: 'user', parts: [{ text: 'lo sur' }] },
        })}\n{"type":"system","subtype":"custom_title","cwd":${JSON.stringify(root)},"sessionId":"${ids.lowSurrogate}","timestamp":"2026-12-03T00:00:01.000Z","systemPayload":{"customTitle":"bad\\uDC00title","titleSource":"manual"}}\n`,
        base + 5_000,
      );

      // Duplicate version keys in .title.json (1,2 rejected; 2,1 accepted)
      writeSession(
        ids.dupVerReject,
        `${makeLine(ids.dupVerReject, 'assistant')}\n`,
        base + 6_000,
      );
      fs.writeFileSync(
        sessionTitleSidecarPath(chatsDir, ids.dupVerReject),
        '{"version":1,"version":2,"displayName":"dup rev","source":"manual","updatedAt":"2026-12-03T00:00:00.000Z"}',
      );
      writeSession(
        ids.dupVerAccept,
        `${makeLine(ids.dupVerAccept, 'assistant')}\n`,
        base + 7_000,
      );
      fs.writeFileSync(
        sessionTitleSidecarPath(chatsDir, ids.dupVerAccept),
        '{"version":2,"version":1,"displayName":"dup ok","source":"manual","updatedAt":"2026-12-03T00:00:00.000Z"}',
      );

      // Both Rust fast path, Rust->JS fallback path (managed_session_header_v1),
      // and pure JS path must refuse FIFO and symlinked .title.json sidecars via
      // public `listSessions({ forCatalog: true })` without blocking or disclosing
      // outside titles.
      const managedFifoId = '31111111-1111-4111-8111-11111111110a';
      const managedSymId = '31111111-1111-4111-8111-11111111110b';
      if (process.platform !== 'win32') {
        const outsideTitle = path.join(root, 'outside.title.json');
        fs.writeFileSync(
          outsideTitle,
          JSON.stringify({
            version: 1,
            displayName: 'OUTSIDE TITLE',
            source: 'manual',
            updatedAt: '2026-12-03T00:00:00.000Z',
          }),
        );
        writeSession(
          ids.fifoSidecar,
          `${makeLine(ids.fifoSidecar, 'assistant')}\n`,
          base + 8_000,
        );
        execFileSync('mkfifo', [
          sessionTitleSidecarPath(chatsDir, ids.fifoSidecar),
        ]);

        writeSession(
          ids.symlinkSidecar,
          `${makeLine(ids.symlinkSidecar, 'assistant')}\n`,
          base + 9_000,
        );
        fs.symlinkSync(
          outsideTitle,
          sessionTitleSidecarPath(chatsDir, ids.symlinkSidecar),
        );

        // Managed headers escalate through the per-entry fallback path in
        // listSessionsWithRustCatalog -> readSessionTitleSidecarForSession.
        writeSession(
          managedFifoId,
          `${makeLine(managedFifoId, 'system', { subtype: 'managed_session_header_v1' })}\n${makeLine(managedFifoId, 'assistant')}\n`,
          base + 10_000,
        );
        execFileSync('mkfifo', [
          sessionTitleSidecarPath(chatsDir, managedFifoId),
        ]);

        writeSession(
          managedSymId,
          `${makeLine(managedSymId, 'system', { subtype: 'managed_session_header_v1' })}\n${makeLine(managedSymId, 'assistant')}\n`,
          base + 11_000,
        );
        fs.symlinkSync(
          outsideTitle,
          sessionTitleSidecarPath(chatsDir, managedSymId),
        );
      }

      const jsRes = await listWithMode(false, { size: 100 });
      const rustRes = await listWithMode(true, { size: 100 });
      expect(rustRes.items).toEqual(jsRes.items);
      // Zero-byte files contribute 0 fallbacks on both tracks. On Unix, the two
      // managed_session_header_v1 sessions fall back on BOTH tracks (2 on JS,
      // 5 + 2 = 7 on Rust).
      expect(jsRes.catalogReadFallbacks).toBe(
        process.platform === 'win32' ? 0 : 2,
      );
      expect(rustRes.catalogReadFallbacks).toBe(
        process.platform === 'win32' ? 5 : 7,
      );
      if (process.platform !== 'win32') {
        for (const sid of [
          ids.fifoSidecar,
          ids.symlinkSidecar,
          managedFifoId,
          managedSymId,
        ]) {
          expect(
            rustRes.items.find((i) => i.sessionId === sid)?.customTitle,
          ).toBeUndefined();
          expect(
            jsRes.items.find((i) => i.sessionId === sid)?.customTitle,
          ).toBeUndefined();
        }
      }
      expect(
        rustRes.items.find((i) => i.sessionId === ids.noTimestamp)?.startTime,
      ).toBeUndefined();
      expect(
        rustRes.items.find((i) => i.sessionId === ids.nullBranch)?.gitBranch,
      ).toBeNull();
      expect(
        rustRes.items.find((i) => i.sessionId === ids.numBranch)?.gitBranch,
      ).toBe(123);
      expect(
        rustRes.items.find((i) => i.sessionId === ids.highSurrogate)
          ?.customTitle,
      ).toBe('bad\ud800title');
      expect(
        rustRes.items.find((i) => i.sessionId === ids.lowSurrogate)
          ?.customTitle,
      ).toBe('bad\udc00title');
      expect(
        rustRes.items.find((i) => i.sessionId === ids.dupVerReject)
          ?.customTitle,
      ).toBeUndefined();
      expect(
        rustRes.items.find((i) => i.sessionId === ids.dupVerAccept)
          ?.customTitle,
      ).toBe('dup ok');
    });

    it('matches JS across the 31->32 default threshold for 65,536-byte and 65,537-byte .title.json sidecars', async () => {
      const base = 1_760_300_000_000;
      const makePaddedSidecar = (targetBytes: number): string => {
        const core = JSON.stringify({
          version: 1,
          displayName: 'Saved title',
          source: 'manual',
          updatedAt: '2026-12-03T00:00:00.000Z',
        });
        const padded = `${core}${' '.repeat(targetBytes - Buffer.byteLength(core))}`;
        expect(Buffer.byteLength(padded)).toBe(targetBytes);
        return padded;
      };

      const id64k = '40000000-0000-4000-8000-000000000001';
      const id64kPlus1 = '40000000-0000-4000-8000-000000000002';
      writeSession(id64k, `${makeLine(id64k, 'assistant')}\n`, base + 1_000);
      fs.writeFileSync(
        sessionTitleSidecarPath(chatsDir, id64k),
        makePaddedSidecar(65_536),
      );
      writeSession(
        id64kPlus1,
        `${makeLine(id64kPlus1, 'assistant')}\n`,
        base + 2_000,
      );
      fs.writeFileSync(
        sessionTitleSidecarPath(chatsDir, id64kPlus1),
        makePaddedSidecar(65_537),
      );

      // Bring total to 31 sessions (below default 32-file threshold -> JS track).
      for (let i = 3; i <= 31; i++) {
        const fillerId = `40000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
        writeSession(
          fillerId,
          `${makeLine(fillerId, 'user', { message: { role: 'user', parts: [{ text: `f${i}` }] } })}\n`,
          base + i * 100,
        );
      }

      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
      vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', '');
      let rustInvocations = 0;
      setSessionScannerExecFileForTesting(((...args: unknown[]) => {
        rustInvocations += 1;
        return (execFile as (...callArgs: unknown[]) => unknown)(...args);
      }) as SessionScannerExecFile);
      const at31 = await service.listSessions({ forCatalog: true, size: 100 });
      expect(rustInvocations).toBe(0);
      expect(at31.items.find((i) => i.sessionId === id64k)?.customTitle).toBe(
        'Saved title',
      );
      expect(
        at31.items.find((i) => i.sessionId === id64kPlus1)?.customTitle,
      ).toBe('Saved title');

      // Add 32nd session (crosses default threshold -> Rust track).
      const filler32 = '40000000-0000-4000-8000-000000000032';
      writeSession(
        filler32,
        `${makeLine(filler32, 'user', { message: { role: 'user', parts: [{ text: 'f32' }] } })}\n`,
        base + 3_200,
      );
      const at32Rust = await service.listSessions({
        forCatalog: true,
        size: 100,
      });
      expect(rustInvocations).toBe(1);
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '1');
      const at32Js = await service.listSessions({
        forCatalog: true,
        size: 100,
      });
      expect(rustInvocations).toBe(1);
      expect(at32Rust).toEqual(at32Js);
      expect(
        at32Rust.items.find((i) => i.sessionId === id64k)?.customTitle,
      ).toBe('Saved title');
      expect(
        at32Rust.items.find((i) => i.sessionId === id64kPlus1)?.customTitle,
      ).toBe('Saved title');
    });

    it('routes Rust per-file fallback through strict title-sidecar reads: retries EMFILE and falls back on EACCES (F1/A2)', async () => {
      const base = 1_760_400_000_000;
      const fallbackId = '50000000-0000-4000-8000-000000000001';
      // managed_session_header_v1 forces Rust to emit status:'fallback', which
      // routes through listSessionsWithRustCatalog's per-file fallback loop.
      writeSession(
        fallbackId,
        `${makeLine(fallbackId, 'system', { subtype: 'managed_session_header_v1' })}\n${makeLine(fallbackId, 'user', { message: { role: 'user', parts: [{ text: 'Native Fallback Prompt' }] } })}\n`,
        base + 1_000,
      );
      fs.writeFileSync(
        sessionTitleSidecarPath(chatsDir, fallbackId),
        JSON.stringify({
          version: 1,
          displayName: 'Native Fallback Title',
          source: 'manual',
          updatedAt: '2026-12-03T00:00:00.000Z',
        }),
      );

      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
      vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', '0');

      const realOpen = fs.promises.open.bind(fs.promises);
      const emfile = Object.assign(new Error('too many open files'), {
        code: 'EMFILE',
      });
      const eacces = Object.assign(new Error('permission denied'), {
        code: 'EACCES',
      });
      let injected: NodeJS.ErrnoException | undefined = emfile;
      const openSpy = vi
        .spyOn(fs.promises, 'open')
        .mockImplementation(async (targetPath, ...rest) => {
          if (
            injected &&
            String(targetPath).endsWith(`${fallbackId}.title.json`)
          ) {
            throw injected;
          }
          return realOpen(targetPath, ...rest);
        });

      try {
        // Transient EMFILE on Rust per-file fallback -> omit + queue retry.
        const onEmfile = await service.listSessions({
          forCatalog: true,
          size: 10,
        });
        expect(onEmfile.catalogReadFallbacks).toBeGreaterThanOrEqual(1);
        expect(onEmfile.items).toEqual([]);
        expect(onEmfile.retryFilenames).toEqual([`${fallbackId}.jsonl`]);

        // Permanent EACCES -> list with first-prompt fallback, no retry.
        injected = eacces;
        const onEacces = await service.listSessions({
          forCatalog: true,
          size: 10,
        });
        expect(onEacces.items).toHaveLength(1);
        expect(onEacces.items[0]?.sessionId).toBe(fallbackId);
        expect(onEacces.items[0]?.prompt).toBe('Native Fallback Prompt');
        expect(onEacces.items[0]?.customTitle).toBeUndefined();
        expect(onEacces.retryFilenames).toBeUndefined();

        // Fault cleared -> intact manual title restored.
        injected = undefined;
        const intact = await service.listSessions({
          forCatalog: true,
          size: 10,
        });
        expect(intact.items).toHaveLength(1);
        expect(intact.items[0]?.customTitle).toBe('Native Fallback Title');
        expect(intact.retryFilenames).toBeUndefined();
      } finally {
        openSpy.mockRestore();
      }
    });
  },
);

describe('forEachPrunedTranscriptLine env controls', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetSessionScannerCacheForTesting();
    setSessionScannerSpawnForTesting(undefined);
  });

  it('honors QWEN_DISABLE_RUST_TRANSCRIPT_INDEX, QWEN_DISABLE_RUST_SESSION_SCAN, and min-bytes threshold', () => {
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '');
    expect(isRustTranscriptIndexDisabled()).toBe(false);
    expect(getRustTranscriptIndexMinBytes()).toBe(
      RUST_TRANSCRIPT_PRUNE_DEFAULT_MIN_BYTES,
    );

    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '1');
    expect(isRustTranscriptIndexDisabled()).toBe(true);
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', 'true');
    expect(isRustTranscriptIndexDisabled()).toBe(true);

    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '1024');
    expect(getRustTranscriptIndexMinBytes()).toBe(1024);
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', 'not-a-number');
    expect(getRustTranscriptIndexMinBytes()).toBe(
      RUST_TRANSCRIPT_PRUNE_DEFAULT_MIN_BYTES,
    );
    vi.stubEnv('QWEN_TRANSCRIPT_INDEX_MIN_BYTES', '-5');
    expect(getRustTranscriptIndexMinBytes()).toBe(
      RUST_TRANSCRIPT_PRUNE_DEFAULT_MIN_BYTES,
    );
  });

  it('returns undefined when spawn fails permanently and memoizes unusable helper', async () => {
    vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
    vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
    let spawns = 0;
    setSessionScannerSpawnForTesting((() => {
      spawns += 1;
      const err = Object.assign(new Error('bad binary'), { code: 'ENOEXEC' });
      throw err;
    }) as unknown as SessionScannerSpawn);

    const first = await forEachPrunedTranscriptLine(
      '/tmp/nonexistent.jsonl',
      { startOffset: 0, endOffset: 100, maxLineBytes: 1024 * 1024 },
      () => {},
    );
    const second = await forEachPrunedTranscriptLine(
      '/tmp/nonexistent.jsonl',
      { startOffset: 0, endOffset: 100, maxLineBytes: 1024 * 1024 },
      () => {},
    );
    expect(first).toBeUndefined();
    expect(second).toBeUndefined();
    expect(spawns).toBe(hasLocalScanner ? 1 : 0);
  });

  it.runIf(hasLocalScanner)(
    'resets idle watchdog while stdout streams steadily and times out only on a real stall',
    async () => {
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');

      // 1) Steady streaming across >idleTimeoutMs succeeds with generous per-chunk slack (190 ms).
      setSessionScannerSpawnForTesting((() => {
        const proc = new EventEmitter() as EventEmitter & {
          stdout: PassThrough;
          stderr: PassThrough;
          kill: () => boolean;
        };
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.kill = () => {
          proc.stdout.end();
          proc.stderr.end();
          proc.emit('close', null, 'SIGTERM');
          return true;
        };
        const line = '{"uuid":"u1"}';
        const totalBytes = Buffer.byteLength(line) * 6 + 6;
        setTimeout(() => {
          proc.stdout.write(
            `${JSON.stringify({ version: 1, bytesRead: totalBytes, endsWithNewline: true })}\n`,
          );
        }, 20);
        for (let i = 0; i < 6; i += 1) {
          setTimeout(
            () => {
              proc.stdout.write(`${i * 15}\t${line.length}\t${line}\n`);
              if (i === 5) {
                proc.stdout.end();
                proc.stderr.end();
                proc.emit('close', 0, null);
              }
            },
            70 + i * 60,
          );
        }
        return proc;
      }) as unknown as SessionScannerSpawn);

      const seen: string[] = [];
      const steadyMeta = await forEachPrunedTranscriptLine(
        '/tmp/steady.jsonl',
        {
          startOffset: 0,
          endOffset: 100,
          maxLineBytes: 1024 * 1024,
          idleTimeoutMs: 250,
          maxTimeoutMs: 5_000,
        },
        (text) => {
          seen.push(text);
        },
      );
      expect(steadyMeta).toEqual({ bytesRead: 84, endsWithNewline: true });
      expect(seen).toHaveLength(6);

      // 2) Stalled helper producing no stdout trips idleTimeoutMs well before maxTimeoutMs.
      let killed = false;
      setSessionScannerSpawnForTesting((() => {
        const proc = new EventEmitter() as EventEmitter & {
          stdout: PassThrough;
          stderr: PassThrough;
          kill: () => boolean;
        };
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.kill = () => {
          killed = true;
          proc.stdout.end();
          proc.stderr.end();
          proc.emit('close', null, 'SIGTERM');
          return true;
        };
        return proc;
      }) as unknown as SessionScannerSpawn);

      const tStallStart = Date.now();
      const stalledMeta = await forEachPrunedTranscriptLine(
        '/tmp/stalled.jsonl',
        {
          startOffset: 0,
          endOffset: 100,
          maxLineBytes: 1024 * 1024,
          idleTimeoutMs: 40,
          maxTimeoutMs: 10_000,
        },
        () => {},
      );
      expect(killed).toBe(true);
      expect(stalledMeta).toBeUndefined();
      // Must fire on the 40 ms idle timer, not the 10 s max ceiling.
      expect(Date.now() - tStallStart).toBeLessThan(2_000);

      // 3) Wedged child ignoring SIGTERM and never closing stdout/close escalates to SIGKILL,
      // unrefs the ChildProcess handle (R2-6), and settles cleanly.
      const signals: Array<string | undefined> = [];
      let unrefCalled = false;
      setSessionScannerSpawnForTesting((() => {
        const proc = new EventEmitter() as EventEmitter & {
          stdout: PassThrough;
          stderr: PassThrough;
          kill: (sig?: string) => boolean;
          unref: () => void;
        };
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.kill = (sig?: string) => {
          signals.push(sig);
          // Intentionally ignore SIGTERM and never emit 'close' or end stdout.
          return true;
        };
        proc.unref = () => {
          unrefCalled = true;
        };
        queueMicrotask(() => {
          proc.stdout.write(
            `${JSON.stringify({ version: 1, bytesRead: 100, endsWithNewline: true })}\n`,
          );
        });
        return proc;
      }) as unknown as SessionScannerSpawn);

      const tWedged = Date.now();
      const wedgedMeta = await forEachPrunedTranscriptLine(
        '/tmp/wedged.jsonl',
        {
          startOffset: 0,
          endOffset: 100,
          maxLineBytes: 1024 * 1024,
          idleTimeoutMs: 25,
          maxTimeoutMs: 10_000,
        },
        () => {},
      );
      expect(wedgedMeta).toBeUndefined();
      expect(signals).toContain('SIGTERM');
      expect(signals).toContain('SIGKILL');
      expect(unrefCalled).toBe(true);
      expect(Date.now() - tWedged).toBeLessThan(2_000);

      // 4) Kill switch reaches forEachPrunedTranscriptLine without spawning.
      let disabledSpawns = 0;
      setSessionScannerSpawnForTesting((() => {
        disabledSpawns += 1;
        throw new Error('must not spawn when disabled');
      }) as unknown as SessionScannerSpawn);
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '1');
      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/disabled.jsonl',
          { startOffset: 0, endOffset: 100, maxLineBytes: 1024 },
          () => {},
        ),
      ).toBeUndefined();
      expect(disabledSpawns).toBe(0);
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');

      // 5) Exit code 1 is transient (re-spawns); exit code 126 is permanent (memoized).
      let transientSpawns = 0;
      setSessionScannerSpawnForTesting((() => {
        transientSpawns += 1;
        const proc = new EventEmitter() as EventEmitter & {
          stdout: PassThrough;
          stderr: PassThrough;
          kill: () => boolean;
        };
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.kill = () => true;
        queueMicrotask(() => {
          proc.stdout.end();
          proc.stderr.end();
          proc.emit('close', 1, null);
        });
        return proc;
      }) as unknown as SessionScannerSpawn);
      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/exit1.jsonl',
          { startOffset: 0, endOffset: 10, maxLineBytes: 1024 },
          () => {},
        ),
      ).toBeUndefined();
      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/exit1.jsonl',
          { startOffset: 0, endOffset: 10, maxLineBytes: 1024 },
          () => {},
        ),
      ).toBeUndefined();
      expect(transientSpawns).toBe(2);

      let perm126Spawns = 0;
      setSessionScannerSpawnForTesting((() => {
        perm126Spawns += 1;
        const proc = new EventEmitter() as EventEmitter & {
          stdout: PassThrough;
          stderr: PassThrough;
          kill: () => boolean;
        };
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.kill = () => true;
        queueMicrotask(() => {
          proc.stdout.end();
          proc.stderr.end();
          proc.emit('close', 126, null);
        });
        return proc;
      }) as unknown as SessionScannerSpawn);
      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/exit126.jsonl',
          { startOffset: 0, endOffset: 10, maxLineBytes: 1024 },
          () => {},
        ),
      ).toBeUndefined();
      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/exit126.jsonl',
          { startOffset: 0, endOffset: 10, maxLineBytes: 1024 },
          () => {},
        ),
      ).toBeUndefined();
      expect(perm126Spawns).toBe(1);
      resetSessionScannerCacheForTesting();

      // 6) Post-stdout-EOF lingering child still enforces maxTimeoutMs and AbortSignal!
      let postEofKilled = false;
      setSessionScannerSpawnForTesting((() => {
        const proc = new EventEmitter() as EventEmitter & {
          stdout: PassThrough;
          stderr: PassThrough;
          kill: () => boolean;
          unref: () => void;
        };
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        let closeTimer: ReturnType<typeof setTimeout> | undefined;
        proc.kill = () => {
          postEofKilled = true;
          if (closeTimer) clearTimeout(closeTimer);
          proc.emit('close', null, 'SIGTERM');
          return true;
        };
        proc.unref = () => {};
        queueMicrotask(() => {
          proc.stdout.write(
            `${JSON.stringify({ version: 1, bytesRead: 14, endsWithNewline: true })}\n`,
          );
          proc.stdout.write('0\t13\t{"uuid":"u1"}\n');
          proc.stdout.end();
          proc.stderr.end();
          // Deliberately delay 'close' well past maxTimeoutMs (50 ms).
          closeTimer = setTimeout(() => {
            proc.emit('close', 0, null);
          }, 260);
        });
        return proc;
      }) as unknown as SessionScannerSpawn);

      const tPostEofTimeout = Date.now();
      const postEofTimeoutMeta = await forEachPrunedTranscriptLine(
        '/tmp/post-eof-timeout.jsonl',
        {
          startOffset: 0,
          endOffset: 14,
          maxLineBytes: 1024,
          idleTimeoutMs: 50,
          maxTimeoutMs: 50,
        },
        () => {},
      );
      expect(postEofKilled).toBe(true);
      expect(postEofTimeoutMeta).toBeUndefined();
      expect(Date.now() - tPostEofTimeout).toBeLessThan(200);

      // Post-stdout-EOF AbortSignal cancels immediately instead of waiting for close.
      let postEofAbortKilled = false;
      setSessionScannerSpawnForTesting((() => {
        const proc = new EventEmitter() as EventEmitter & {
          stdout: PassThrough;
          stderr: PassThrough;
          kill: () => boolean;
          unref: () => void;
        };
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        let closeTimer: ReturnType<typeof setTimeout> | undefined;
        proc.kill = () => {
          postEofAbortKilled = true;
          if (closeTimer) clearTimeout(closeTimer);
          proc.emit('close', null, 'SIGTERM');
          return true;
        };
        proc.unref = () => {};
        queueMicrotask(() => {
          proc.stdout.write(
            `${JSON.stringify({ version: 1, bytesRead: 14, endsWithNewline: true })}\n`,
          );
          proc.stdout.write('0\t13\t{"uuid":"u1"}\n');
          proc.stdout.end();
          proc.stderr.end();
          closeTimer = setTimeout(() => {
            proc.emit('close', 0, null);
          }, 260);
        });
        return proc;
      }) as unknown as SessionScannerSpawn);

      const postEofCtrl = new AbortController();
      const abortTimer = setTimeout(() => {
        postEofCtrl.abort(new Error('post-eof-aborted'));
      }, 30);
      const tPostEofAbort = Date.now();
      try {
        await expect(
          forEachPrunedTranscriptLine(
            '/tmp/post-eof-abort.jsonl',
            {
              startOffset: 0,
              endOffset: 14,
              maxLineBytes: 1024,
              idleTimeoutMs: 5_000,
              maxTimeoutMs: 5_000,
              signal: postEofCtrl.signal,
            },
            () => {},
          ),
        ).rejects.toThrow('post-eof-aborted');
      } finally {
        clearTimeout(abortTimer);
      }
      expect(postEofAbortKilled).toBe(true);
      expect(Date.now() - tPostEofAbort).toBeLessThan(200);
    },
  );

  it.runIf(hasLocalScanner)(
    'memoizes async spawn error events and rejects bad protocol headers or malformed record lines',
    async () => {
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');

      // 1) Bad protocol header (version !== 1) returns undefined cleanly.
      setSessionScannerSpawnForTesting((() => {
        const proc = new EventEmitter() as EventEmitter & {
          stdout: PassThrough;
          stderr: PassThrough;
          kill: () => boolean;
        };
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.kill = () => {
          proc.stdout.end();
          proc.stderr.end();
          proc.emit('close', null, 'SIGTERM');
          return true;
        };
        queueMicrotask(() => {
          proc.stdout.write(
            '{"version":2,"bytesRead":10,"endsWithNewline":true}\n',
          );
        });
        return proc;
      }) as unknown as SessionScannerSpawn);
      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/bad-ver.jsonl',
          { startOffset: 0, endOffset: 10, maxLineBytes: 1024 },
          () => {},
        ),
      ).toBeUndefined();

      // 2) Malformed record line (missing tab delimiters) returns undefined cleanly.
      setSessionScannerSpawnForTesting((() => {
        const proc = new EventEmitter() as EventEmitter & {
          stdout: PassThrough;
          stderr: PassThrough;
          kill: () => boolean;
        };
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.kill = () => {
          proc.stdout.end();
          proc.stderr.end();
          proc.emit('close', null, 'SIGTERM');
          return true;
        };
        queueMicrotask(() => {
          proc.stdout.write(
            '{"version":1,"bytesRead":10,"endsWithNewline":true}\n',
          );
          proc.stdout.write('malformed-no-tabs\n');
        });
        return proc;
      }) as unknown as SessionScannerSpawn);
      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/bad-rec.jsonl',
          { startOffset: 0, endOffset: 10, maxLineBytes: 1024 },
          () => {},
        ),
      ).toBeUndefined();

      // 3) Async child 'error' event with permanent code ENOEXEC memoizes failed binary.
      let asyncSpawns = 0;
      setSessionScannerSpawnForTesting((() => {
        asyncSpawns += 1;
        const proc = new EventEmitter() as EventEmitter & {
          stdout: PassThrough;
          stderr: PassThrough;
          kill: () => boolean;
        };
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        proc.kill = () => true;
        queueMicrotask(() => {
          proc.stdout.end();
          proc.stderr.end();
          proc.emit(
            'error',
            Object.assign(new Error('exec format'), { code: 'ENOEXEC' }),
          );
        });
        return proc;
      }) as unknown as SessionScannerSpawn);
      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/async-err.jsonl',
          { startOffset: 0, endOffset: 10, maxLineBytes: 1024 },
          () => {},
        ),
      ).toBeUndefined();
      expect(
        await forEachPrunedTranscriptLine(
          '/tmp/async-err.jsonl',
          { startOffset: 0, endOffset: 10, maxLineBytes: 1024 },
          () => {},
        ),
      ).toBeUndefined();
      expect(asyncSpawns).toBe(1);
    },
  );
});

describe.runIf(hasLocalScanner)(
  'forEachPrunedTranscriptLine Rust binary parity & safety',
  () => {
    let tempDir: string;

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-prune-transcript-'));
      vi.stubEnv('QWEN_DISABLE_RUST_TRANSCRIPT_INDEX', '');
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '');
      resetSessionScannerCacheForTesting();
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      resetSessionScannerCacheForTesting();
      setSessionScannerSpawnForTesting(undefined);
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('preserves framing, provenance, hook_lifecycle, inlineData mimeType, and emits malformed/ambiguous lines verbatim', async () => {
      const file = path.join(tempDir, 'sample.jsonl');
      const l1 = JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: 's1',
        timestamp: '2026-12-04T00:00:00.000Z',
        type: 'user',
        provenance: 'real_user',
        cwd: '/secret/cwd',
        gitBranch: 'main',
        model: 'qwen-max',
        version: '0.29.4',
        toolCallResult: { stdout: 'huge'.repeat(100) },
        message: {
          role: 'user',
          parts: [
            { text: 'keep exact user text' },
            {
              inlineData: {
                mimeType: 'image/png',
                data: 'A'.repeat(200),
              },
            },
          ],
        },
      });
      const l2 = JSON.stringify({
        uuid: 'u2',
        parentUuid: 'u1',
        sessionId: 's1',
        timestamp: '2026-12-04T00:00:01.000Z',
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            { text: 'B'.repeat(400) },
            {
              functionCall: {
                id: 'c1',
                name: 'read_file',
                args: { p: 'x'.repeat(500) },
              },
            },
            {
              functionResponse: {
                id: 'c1',
                name: 'read_file',
                response: { out: 'y'.repeat(500) },
              },
            },
          ],
        },
      });
      const l3 = JSON.stringify({
        uuid: 'u3',
        parentUuid: 'u2',
        sessionId: 's1',
        timestamp: '2026-12-04T00:00:02.000Z',
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'hook_lifecycle',
            status: 'completed',
            hookName: 'pre_tool',
            customPayload: { nested: 42 },
          },
        },
      });
      const l4MalformedDropped = '{"uuid":"u4","toolCallResult":NaN}';
      const l5DuplicateKey = '{"uuid":"u5","uuid":"u5b","type":"assistant"}';
      const l6EscapedKey = '{"\\u0075uid":"u6","type":"assistant"}';
      const l7Glued = '{"uuid":"u7a"}{"uuid":"u7b"}';
      const l7bKindHook = JSON.stringify({
        uuid: 'u7b-hook',
        parentUuid: 'u3',
        sessionId: 's1',
        timestamp: '2026-12-04T00:00:02.500Z',
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            v: 1,
            kind: 'hook',
            agentId: null,
            promptId: 'p-1',
            executionId: 'e-1',
          },
        },
      });
      const l7cEscapedType =
        '{"uuid":"u7c","type":"\\u0075ser","toolCallResult":{"keep":1}}';
      const l7dUnicodeSpaces = `{"uuid":"u7d","parentUuid":"u3","sessionId":"s1","timestamp":"2026-12-04T00:00:02.750Z","type":"assistant","message":{"role":"model","parts":[{"text":"${'\\u0020'.repeat(50)}"}]}}`;
      const l8NoTrailingNewline = JSON.stringify({
        uuid: 'u8',
        parentUuid: 'u3',
        sessionId: 's1',
        timestamp: '2026-12-04T00:00:03.000Z',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'short text' }] },
      });

      const content =
        l1 +
        '\r\n' +
        l2 +
        '\n' +
        l3 +
        '\r\n' +
        l4MalformedDropped +
        '\n' +
        l5DuplicateKey +
        '\n' +
        l6EscapedKey +
        '\n' +
        l7Glued +
        '\n' +
        l7bKindHook +
        '\n' +
        l7cEscapedType +
        '\n' +
        l7dUnicodeSpaces +
        '\n' +
        l8NoTrailingNewline;
      fs.writeFileSync(file, content);

      const seen: Array<{ text: string; offset: number; length: number }> = [];
      const meta = await forEachPrunedTranscriptLine(
        file,
        {
          startOffset: 0,
          endOffset: Buffer.byteLength(content),
          maxLineBytes: 1024 * 1024,
        },
        (text, offset, length) => {
          seen.push({ text, offset, length });
        },
      );

      expect(meta).toEqual({
        bytesRead: Buffer.byteLength(content),
        endsWithNewline: false,
      });
      expect(seen).toHaveLength(11);

      // Verify exact byte offsets & lengths excluding \r and \n
      expect(seen[0]!.offset).toBe(0);
      expect(seen[0]!.length).toBe(Buffer.byteLength(l1));
      const p1 = JSON.parse(seen[0]!.text);
      expect(p1.provenance).toBe('real_user');
      expect(p1.toolCallResult).toBeUndefined();
      expect(p1.cwd).toBeUndefined();
      expect(p1.message.parts[0].text).toBe('keep exact user text');
      expect(p1.message.parts[1].inlineData).toEqual({
        mimeType: 'image/png',
        data: '',
      });

      const expectedOffset2 = Buffer.byteLength(l1 + '\r\n');
      expect(seen[1]!.offset).toBe(expectedOffset2);
      expect(seen[1]!.length).toBe(Buffer.byteLength(l2));
      const p2 = JSON.parse(seen[1]!.text);
      expect(p2.message.parts[0].text).toBe('x');
      expect(p2.message.parts[1].functionCall).toEqual({
        id: 'c1',
        name: 'read_file',
      });
      expect(p2.message.parts[2].functionResponse).toEqual({
        id: 'c1',
        name: 'read_file',
      });

      // hook_lifecycle preserved verbatim
      const p3 = JSON.parse(seen[2]!.text);
      expect(p3.systemPayload.uiEvent).toEqual({
        'event.name': 'hook_lifecycle',
        status: 'completed',
        hookName: 'pre_tool',
        customPayload: { nested: 42 },
      });

      // Fail-closed: malformed dropped key, duplicate key, escaped key, glued JSON all verbatim
      expect(seen[3]!.text).toBe(l4MalformedDropped);
      expect(seen[4]!.text).toBe(l5DuplicateKey);
      expect(seen[5]!.text).toBe(l6EscapedKey);
      expect(seen[6]!.text).toBe(l7Glued);
      // ui_telemetry with kind:"hook" preserved verbatim even without event.name:"hook_lifecycle"
      expect(JSON.parse(seen[7]!.text).systemPayload.uiEvent).toEqual({
        v: 1,
        kind: 'hook',
        agentId: null,
        promptId: 'p-1',
        executionId: 'e-1',
      });
      // Escaped type value emitted verbatim
      expect(seen[8]!.text).toBe(l7cEscapedType);
      // Long assistant text consisting solely of \u0020 escaped spaces must NOT be collapsed to "x"
      const p7d = JSON.parse(seen[9]!.text);
      expect(p7d.message.parts[0].text).toBe(' '.repeat(50));

      // Short assistant text preserved verbatim
      const p8 = JSON.parse(seen[10]!.text);
      expect(p8.message.parts[0].text).toBe('short text');
    });

    it('supports parallel multi-threaded slicing (>1 MiB) and incremental startOffset/endOffset slices with exact offsets', async () => {
      const file = path.join(tempDir, 'parallel.jsonl');
      const lines: string[] = [];
      const expectedMeta: Array<{
        offset: number;
        length: number;
        uuid: string;
      }> = [];
      let cursor = 0;
      const padding = 'Z'.repeat(2048);
      for (let i = 0; i < 650; i++) {
        const uuid = `u-${i}`;
        const line = JSON.stringify({
          uuid,
          parentUuid: i === 0 ? null : `u-${i - 1}`,
          sessionId: 's-par',
          timestamp: '2026-12-04T00:00:00.000Z',
          type: 'assistant',
          toolCallResult: { big: padding },
          message: { role: 'model', parts: [{ text: `中文🚀-${i}` }] },
        });
        const delim = i % 3 === 0 ? '\r\n' : '\n';
        lines.push(line + delim);
        expectedMeta.push({
          offset: cursor,
          length: Buffer.byteLength(line),
          uuid,
        });
        cursor += Buffer.byteLength(line + delim);
      }
      fs.writeFileSync(file, lines.join(''));
      expect(cursor).toBeGreaterThan(1024 * 1024);

      const collected: Array<{ offset: number; length: number; uuid: string }> =
        [];
      const meta = await forEachPrunedTranscriptLine(
        file,
        { startOffset: 0, endOffset: cursor, maxLineBytes: 1024 * 1024 },
        (text, offset, length) => {
          const parsed = JSON.parse(text);
          collected.push({ offset, length, uuid: parsed.uuid });
        },
      );
      expect(meta).toEqual({ bytesRead: cursor, endsWithNewline: true });
      expect(collected).toEqual(expectedMeta);

      // Incremental slice from line 400 to line 550
      const sliceStart = expectedMeta[400]!.offset;
      const sliceEnd = expectedMeta[550]!.offset;
      const sliced: Array<{ offset: number; length: number; uuid: string }> =
        [];
      const sliceMeta = await forEachPrunedTranscriptLine(
        file,
        {
          startOffset: sliceStart,
          endOffset: sliceEnd,
          maxLineBytes: 1024 * 1024,
        },
        (text, offset, length) => {
          const parsed = JSON.parse(text);
          sliced.push({ offset, length, uuid: parsed.uuid });
        },
      );
      expect(sliceMeta).toEqual({
        bytesRead: sliceEnd - sliceStart,
        endsWithNewline: true,
      });
      expect(sliced).toEqual(expectedMeta.slice(400, 550));
    });

    it('matches --threads 1 byte-for-byte against multi-threaded --threads 4 on a >2 MiB fixture', async () => {
      const file = path.join(tempDir, 'mt-2mib.jsonl');
      const pad = 'P'.repeat(3000);
      const lines: string[] = [];
      for (let i = 0; i < 750; i += 1) {
        lines.push(
          JSON.stringify({
            uuid: `mt-${i}`,
            parentUuid: i === 0 ? null : `mt-${i - 1}`,
            sessionId: 's-mt',
            timestamp: '2026-12-04T00:00:00.000Z',
            type: i % 5 === 0 ? 'user' : 'assistant',
            provenance: i % 5 === 0 ? 'real_user' : undefined,
            toolCallResult: { big: pad },
            message: {
              role: i % 5 === 0 ? 'user' : 'model',
              parts: [{ text: `record-${i}-中文🚀` }],
            },
          }) + (i % 4 === 0 ? '\r\n' : '\n'),
        );
      }
      const content = lines.join('');
      fs.writeFileSync(file, content);
      const size = Buffer.byteLength(content);
      expect(size).toBeGreaterThan(2 * 1024 * 1024);

      const single: Array<[number, number, string]> = [];
      const parallel: Array<[number, number, string]> = [];
      const meta1 = await forEachPrunedTranscriptLine(
        file,
        {
          startOffset: 0,
          endOffset: size,
          maxLineBytes: 1024 * 1024,
          threads: 1,
        },
        (text, offset, length) => {
          single.push([offset, length, text]);
        },
      );
      const meta4 = await forEachPrunedTranscriptLine(
        file,
        {
          startOffset: 0,
          endOffset: size,
          maxLineBytes: 1024 * 1024,
          threads: 4,
        },
        (text, offset, length) => {
          parallel.push([offset, length, text]);
        },
      );

      expect(meta4).toEqual(meta1);
      expect(parallel).toEqual(single);
      expect(parallel).toHaveLength(750);
    });

    it('throws RustTranscriptLineTooLargeError with measuredBytes when a line exceeds maxLineBytes', async () => {
      const file = path.join(tempDir, 'oversized.jsonl');
      const longLine = JSON.stringify({ uuid: 'u1', pad: 'x'.repeat(200) });
      fs.writeFileSync(file, longLine + '\r\n');

      await expect(
        forEachPrunedTranscriptLine(
          file,
          {
            startOffset: 0,
            endOffset: Buffer.byteLength(longLine) + 2,
            maxLineBytes: 100,
          },
          () => {},
        ),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(RustTranscriptLineTooLargeError);
        // Raw line length before \n includes the trailing \r
        expect((err as RustTranscriptLineTooLargeError).measuredBytes).toBe(
          Buffer.byteLength(longLine) + 1,
        );
        return true;
      });
    });

    it.skipIf(process.platform === 'win32')(
      'refuses symlink and FIFO targets cleanly without hanging while accepting the regular target',
      async () => {
        const realFile = path.join(tempDir, 'real.jsonl');
        fs.writeFileSync(realFile, '{"uuid":"u1"}\n');
        const symFile = path.join(tempDir, 'sym.jsonl');
        fs.symlinkSync(realFile, symFile);

        // Positive control: the regular file succeeds with the real helper binary.
        const bin = resolveSessionScanner()!;
        const okOut = execFileSync(bin, ['prune-transcript', realFile], {
          encoding: 'utf8',
          timeout: 5_000,
        });
        expect(JSON.parse(okOut.split('\n')[0]!).bytesRead).toBe(14);

        const symResult = await forEachPrunedTranscriptLine(
          symFile,
          { startOffset: 0, endOffset: 100, maxLineBytes: 1024 * 1024 },
          () => {},
        );
        expect(symResult).toBeUndefined();

        // Direct binary check verifies refusal exit code + stderr identity (not a crash/stub).
        let symStatus = 0;
        let symStderr = '';
        try {
          execFileSync(bin, ['prune-transcript', symFile], {
            stdio: 'pipe',
            timeout: 5_000,
          });
        } catch (err) {
          const e = err as { status?: number; stderr?: Buffer | string };
          symStatus = e.status ?? 0;
          symStderr = String(e.stderr ?? '');
        }
        expect(symStatus).toBe(1);
        expect(symStderr).toMatch(/not a regular file|unable to open/i);

        const fifoFile = path.join(tempDir, 'pipe.jsonl');
        execFileSync('mkfifo', [fifoFile]);
        const fifoResult = await forEachPrunedTranscriptLine(
          fifoFile,
          { startOffset: 0, endOffset: 100, maxLineBytes: 1024 * 1024 },
          () => {},
        );
        expect(fifoResult).toBeUndefined();

        let fifoStatus = 0;
        let fifoStderr = '';
        try {
          execFileSync(bin, ['prune-transcript', fifoFile], {
            stdio: 'pipe',
            timeout: 5_000,
          });
        } catch (err) {
          const e = err as { status?: number; stderr?: Buffer | string };
          fifoStatus = e.status ?? 0;
          fifoStderr = String(e.stderr ?? '');
        }
        expect(fifoStatus).toBe(1);
        expect(fifoStderr).toMatch(/not a regular file|unable to open/i);
      },
    );

    it('propagates AbortSignal cancellation immediately and mid-stream', async () => {
      const file = path.join(tempDir, 'abort.jsonl');
      const lines =
        Array.from({ length: 50 }, (_, i) =>
          JSON.stringify({
            uuid: `a-${i}`,
            type: 'user',
            message: { role: 'user', parts: [{ text: 'hi' }] },
          }),
        ).join('\n') + '\n';
      fs.writeFileSync(file, lines);

      // 1) Pre-aborted signal rejects immediately.
      const pre = new AbortController();
      pre.abort(new Error('cancelled-before'));
      await expect(
        forEachPrunedTranscriptLine(
          file,
          {
            startOffset: 0,
            endOffset: Buffer.byteLength(lines),
            maxLineBytes: 1024 * 1024,
            signal: pre.signal,
          },
          () => {},
        ),
      ).rejects.toThrow('cancelled-before');

      // 2) Mid-stream abort triggered after line 1 stops iteration and abandons child.
      const mid = new AbortController();
      let delivered = 0;
      await expect(
        forEachPrunedTranscriptLine(
          file,
          {
            startOffset: 0,
            endOffset: Buffer.byteLength(lines),
            maxLineBytes: 1024 * 1024,
            signal: mid.signal,
          },
          () => {
            delivered += 1;
            if (delivered === 1) {
              mid.abort(new Error('cancelled-mid-stream'));
            }
          },
        ),
      ).rejects.toThrow('cancelled-mid-stream');
      expect(delivered).toBe(1);
    });

    it('covers all transforming pruning-contract subtypes and exact text/inlineData/info gates', async () => {
      const file = path.join(tempDir, 'all-subtypes.jsonl');
      const records = [
        // Non-hook ui_telemetry reduced to { event.name, prompt_id }
        JSON.stringify({
          uuid: 's-tel',
          parentUuid: null,
          sessionId: 's1',
          timestamp: '2026-12-04T00:00:00.000Z',
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: {
            uiEvent: {
              'event.name': 'api_response',
              prompt_id: 'p-1',
              hugeExtra: 'E'.repeat(500),
            },
          },
        }),
        // chat_compression with truthy compressedHistory and null info (key stays present as true)
        JSON.stringify({
          uuid: 's-cc1',
          parentUuid: 's-tel',
          sessionId: 's1',
          timestamp: '2026-12-04T00:00:01.000Z',
          type: 'system',
          subtype: 'chat_compression',
          systemPayload: {
            compressedHistory: [{ role: 'user', parts: [{ text: 'big' }] }],
            info: null,
          },
        }),
        // chat_compression with falsy compressedHistory
        JSON.stringify({
          uuid: 's-cc2',
          parentUuid: 's-cc1',
          sessionId: 's1',
          timestamp: '2026-12-04T00:00:02.000Z',
          type: 'system',
          subtype: 'chat_compression',
          systemPayload: { compressedHistory: false },
        }),
        // file_history_snapshot reduced to snapshots[*].promptId
        JSON.stringify({
          uuid: 's-fh',
          parentUuid: 's-cc2',
          sessionId: 's1',
          timestamp: '2026-12-04T00:00:03.000Z',
          type: 'system',
          subtype: 'file_history_snapshot',
          systemPayload: {
            snapshots: [{ promptId: 'p-1', backups: { a: 'B'.repeat(500) } }],
          },
        }),
        // attribution_snapshot reduced to { snapshot: true }
        JSON.stringify({
          uuid: 's-attr',
          parentUuid: 's-fh',
          sessionId: 's1',
          timestamp: '2026-12-04T00:00:04.000Z',
          type: 'system',
          subtype: 'attribution_snapshot',
          systemPayload: { snapshot: { entries: ['x'] }, extra: 123 },
        }),
        // memory_catalog_snapshot & permission_context_snapshot omit systemPayload
        JSON.stringify({
          uuid: 's-mem',
          parentUuid: 's-attr',
          sessionId: 's1',
          timestamp: '2026-12-04T00:00:05.000Z',
          type: 'system',
          subtype: 'memory_catalog_snapshot',
          systemPayload: { catalog: 'C'.repeat(500) },
        }),
        JSON.stringify({
          uuid: 's-perm',
          parentUuid: 's-mem',
          sessionId: 's1',
          timestamp: '2026-12-04T00:00:06.000Z',
          type: 'system',
          subtype: 'permission_context_snapshot',
          systemPayload: { rules: ['allow'] },
        }),
        // tool_result omits toolCallResult and functionResponse.response while keeping {id, name}
        JSON.stringify({
          uuid: 's-tr',
          parentUuid: 's-perm',
          sessionId: 's1',
          timestamp: '2026-12-04T00:00:07.000Z',
          type: 'tool_result',
          toolCallResult: { stdout: 'T'.repeat(500) },
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'fc-9',
                  name: 'read_file',
                  response: { content: 'F'.repeat(500) },
                },
              },
            ],
          },
        }),
        // assistant 100-byte text + whitespace-only text kept verbatim; assistant inlineData omitted
        JSON.stringify({
          uuid: 's-asst',
          parentUuid: 's-tr',
          sessionId: 's1',
          timestamp: '2026-12-04T00:00:08.000Z',
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              { text: 'a'.repeat(100) },
              { text: ' '.repeat(300) },
              { inlineData: { mimeType: 'image/png', data: 'D'.repeat(200) } },
            ],
          },
        }),
        // user short (<=64B) inlineData.data kept verbatim
        JSON.stringify({
          uuid: 's-u-short',
          parentUuid: 's-asst',
          sessionId: 's1',
          timestamp: '2026-12-04T00:00:09.000Z',
          type: 'user',
          message: {
            role: 'user',
            parts: [
              { inlineData: { mimeType: 'image/png', data: 'QUJDREVGRw==' } },
            ],
          },
        }),
      ];
      const payload = `${records.join('\n')}\n`;
      fs.writeFileSync(file, payload);

      const parsed: Array<Record<string, unknown>> = [];
      const meta = await forEachPrunedTranscriptLine(
        file,
        {
          startOffset: 0,
          endOffset: Buffer.byteLength(payload),
          maxLineBytes: 1024 * 1024,
        },
        (text) => {
          parsed.push(JSON.parse(text));
        },
      );
      expect(meta).toEqual({
        bytesRead: Buffer.byteLength(payload),
        endsWithNewline: true,
      });
      expect(parsed).toHaveLength(10);

      expect(parsed[0]!['systemPayload']).toEqual({
        uiEvent: { 'event.name': 'api_response', prompt_id: 'p-1' },
      });
      expect(parsed[1]!['systemPayload']).toEqual({
        compressedHistory: true,
        info: true,
      });
      expect(parsed[2]!['systemPayload']).toEqual({ compressedHistory: false });
      expect(parsed[3]!['systemPayload']).toEqual({
        snapshots: [{ promptId: 'p-1' }],
      });
      expect(parsed[4]!['systemPayload']).toEqual({ snapshot: true });
      expect(parsed[5]!['systemPayload']).toBeUndefined();
      expect(parsed[6]!['systemPayload']).toBeUndefined();
      expect(parsed[7]!['toolCallResult']).toBeUndefined();
      expect(parsed[7]!['message']).toEqual({
        role: 'user',
        parts: [{ functionResponse: { id: 'fc-9', name: 'read_file' } }],
      });
      expect(parsed[8]!['message']).toEqual({
        role: 'model',
        parts: [{ text: 'a'.repeat(100) }, { text: ' '.repeat(300) }, {}],
      });
      expect(parsed[9]!['message']).toEqual({
        role: 'user',
        parts: [
          { inlineData: { mimeType: 'image/png', data: 'QUJDREVGRw==' } },
        ],
      });
    });

    it('streams an 8 MiB single-line record linearly without quadratic slowdown', async () => {
      // Measure pure stdout chunk assembly scaling (1 MiB vs 8 MiB in 64 KiB chunks)
      // so restoring quadratic O(k^2) concatenation (~350 ms vs ~12 ms) fails loudly.
      const runChunkedAssembly = async (sizeMiB: number) => {
        const bodyLen = sizeMiB * 1024 * 1024;
        const header = `${JSON.stringify({ version: 1, bytesRead: bodyLen + 1, endsWithNewline: true })}\n`;
        const prefix = `0\t${bodyLen}\t`;
        const chunk64k = Buffer.alloc(64 * 1024, 0x55);
        setSessionScannerSpawnForTesting((() => {
          const proc = new EventEmitter() as EventEmitter & {
            stdout: PassThrough;
            stderr: PassThrough;
            kill: () => boolean;
          };
          proc.stdout = new PassThrough();
          proc.stderr = new PassThrough();
          proc.kill = () => true;
          queueMicrotask(() => {
            proc.stdout.write(header);
            proc.stdout.write(prefix);
            for (let i = 0; i < sizeMiB * 16; i += 1) {
              proc.stdout.write(chunk64k);
            }
            proc.stdout.write('\n');
            proc.stdout.end();
            proc.stderr.end();
            proc.emit('close', 0, null);
          });
          return proc;
        }) as unknown as SessionScannerSpawn);

        let measuredLen = 0;
        const t0 = performance.now();
        const meta = await forEachPrunedTranscriptLine(
          '/tmp/chunked.jsonl',
          {
            startOffset: 0,
            endOffset: bodyLen + 1,
            maxLineBytes: 32 * 1024 * 1024,
          },
          (text) => {
            measuredLen = text.length;
          },
        );
        const ms = performance.now() - t0;
        expect(meta).toEqual({ bytesRead: bodyLen + 1, endsWithNewline: true });
        expect(measuredLen).toBe(bodyLen);
        return ms;
      };

      const ms1 = await runChunkedAssembly(1);
      const ms8 = await runChunkedAssembly(8);
      setSessionScannerSpawnForTesting(undefined);
      // Linear assembly of 8 MiB takes ~10-25 ms; quadratic takes >300 ms and scales ~64x.
      expect(ms8).toBeLessThan(150);
      expect(ms8).toBeLessThan(Math.max(80, ms1 * 20));
    });

    it('enforces maxTimeoutMs independently while stdout keeps resetting idleTimeoutMs (R3-4)', async () => {
      let maxKilled = false;
      setSessionScannerSpawnForTesting((() => {
        const proc = new EventEmitter() as EventEmitter & {
          stdout: PassThrough;
          stderr: PassThrough;
          kill: () => boolean;
          unref: () => void;
        };
        proc.stdout = new PassThrough();
        proc.stderr = new PassThrough();
        let dripTimer: ReturnType<typeof setInterval> | undefined;
        proc.kill = () => {
          maxKilled = true;
          if (dripTimer) clearInterval(dripTimer);
          proc.stdout.end();
          proc.stderr.end();
          proc.emit('close', null, 'SIGTERM');
          return true;
        };
        proc.unref = () => {};
        queueMicrotask(() => {
          proc.stdout.write(
            `${JSON.stringify({ version: 1, bytesRead: 1000, endsWithNewline: true })}\n`,
          );
          let seq = 0;
          // Emit a line every 25 ms so idleTimeoutMs (5,000 ms) never expires,
          // ensuring maxTimeoutMs (160 ms) is the sole timer that terminates the child.
          dripTimer = setInterval(() => {
            seq += 1;
            if (!proc.stdout.destroyed) {
              proc.stdout.write(`${seq * 15}\t14\t{"uuid":"u${seq}"}\n`);
            }
          }, 25);
        });
        return proc;
      }) as unknown as SessionScannerSpawn);

      let linesSeen = 0;
      const t0 = Date.now();
      const meta = await forEachPrunedTranscriptLine(
        '/tmp/max-timeout-only.jsonl',
        {
          startOffset: 0,
          endOffset: 1000,
          maxLineBytes: 1024,
          idleTimeoutMs: 5_000,
          maxTimeoutMs: 160,
        },
        () => {
          linesSeen += 1;
        },
      );
      const elapsed = Date.now() - t0;
      setSessionScannerSpawnForTesting(undefined);

      expect(maxKilled).toBe(true);
      expect(meta).toBeUndefined();
      expect(linesSeen).toBeGreaterThanOrEqual(1);
      expect(elapsed).toBeLessThan(1_500);
    });

    it('prunes a 100k-member wide uiEvent object in O(m) time and still emits wide duplicate-key objects verbatim (R3-1)', async () => {
      const tmpDir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-wide-prune-'));
      try {
        const widePath = path.join(tmpDir, 'wide-100k.jsonl');
        const fields = ['"event.name":"wide_evt"', '"prompt_id":"p-wide"'];
        for (let i = 0; i < 100_000; i += 1) {
          fields.push(`"k${i}":1`);
        }
        const wideLine = `{"uuid":"w1","parentUuid":null,"sessionId":"s1","timestamp":"2026-12-04T00:00:00.000Z","type":"system","subtype":"ui_telemetry","systemPayload":{"uiEvent":{${fields.join(',')}}}}\n`;
        fs.writeFileSync(widePath, wideLine, 'utf8');
        const wideSize = fs.statSync(widePath).size;

        const outWide: string[] = [];
        const t0 = performance.now();
        const wideMeta = await forEachPrunedTranscriptLine(
          widePath,
          {
            startOffset: 0,
            endOffset: wideSize,
            maxLineBytes: 32 * 1024 * 1024,
          },
          (text) => {
            outWide.push(text);
          },
        );
        const elapsedMs = performance.now() - t0;
        expect(wideMeta).toEqual({
          bytesRead: wideSize,
          endsWithNewline: true,
        });
        expect(outWide).toHaveLength(1);
        expect(JSON.parse(outWide[0]!)).toEqual({
          uuid: 'w1',
          parentUuid: null,
          sessionId: 's1',
          timestamp: '2026-12-04T00:00:00.000Z',
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: {
            uiEvent: {
              'event.name': 'wide_evt',
              prompt_id: 'p-wide',
            },
          },
        });
        // O(m) HashSet pruning completes in ~20-80 ms; O(m^2) linear scan takes >11,000 ms.
        expect(elapsedMs).toBeLessThan(3_000);

        const dupPath = path.join(tmpDir, 'dup-wide.jsonl');
        const dupFields: string[] = [];
        for (let i = 0; i < 32; i += 1) dupFields.push(`"d${i}":1`);
        dupFields.push('"d5":2');
        const dupLine = `{"uuid":"w2","parentUuid":null,"sessionId":"s1","timestamp":"2026-12-04T00:00:00.000Z","type":"system","subtype":"ui_telemetry","systemPayload":{"uiEvent":{${dupFields.join(',')}}}}`;
        fs.writeFileSync(dupPath, `${dupLine}\n`, 'utf8');
        const dupSize = fs.statSync(dupPath).size;
        const outDup: string[] = [];
        await forEachPrunedTranscriptLine(
          dupPath,
          {
            startOffset: 0,
            endOffset: dupSize,
            maxLineBytes: 1024 * 1024,
          },
          (text) => {
            outDup.push(text);
          },
        );
        expect(outDup).toEqual([dupLine]);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('emits single-pass linear SHA-256 and chunked hash metadata matching OpenSSL across multi-threaded boundaries and enforces trailer protocol errors', async () => {
      const tmpDir = fs.mkdtempSync(path.join(tmpdir(), 'qwen-emit-hash-'));
      try {
        const filePath = path.join(tmpDir, 'multi-chunk.jsonl');
        const lines: string[] = [];
        for (let i = 0; i < 65; i += 1) {
          const pad = i === 12 ? 'L'.repeat(80 * 1024) : 'P'.repeat(24 * 1024);
          lines.push(
            JSON.stringify({
              uuid: `eh-${i}`,
              parentUuid: i === 0 ? null : `eh-${i - 1}`,
              sessionId: '11111111-2222-4333-8444-555555555555',
              timestamp: '2026-12-06T00:00:00.000Z',
              type: i === 0 ? 'user' : 'assistant',
              toolCallResult: { big: pad },
              message: {
                role: i === 0 ? 'user' : 'model',
                parts: [{ text: `line-${i}` }],
              },
            }),
          );
        }
        const payload = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
        fs.writeFileSync(filePath, payload);
        expect(payload.length).toBeGreaterThan(1024 * 1024);

        const out1: string[] = [];
        const meta1 = await forEachPrunedTranscriptLine(
          filePath,
          {
            startOffset: 0,
            endOffset: payload.length,
            maxLineBytes: 32 * 1024 * 1024,
            threads: 1,
            emitHash: true,
            chunkSize: 128 * 1024,
          },
          (text, offset, length) => {
            out1.push(`${offset}:${length}:${text}`);
          },
        );
        const out4: string[] = [];
        const meta4 = await forEachPrunedTranscriptLine(
          filePath,
          {
            startOffset: 0,
            endOffset: payload.length,
            maxLineBytes: 32 * 1024 * 1024,
            threads: 4,
            emitHash: true,
            chunkSize: 128 * 1024,
          },
          (text, offset, length) => {
            out4.push(`${offset}:${length}:${text}`);
          },
        );
        expect(out4).toEqual(out1);
        expect(meta4).toEqual(meta1);
        expect(meta4?.hash?.sha256).toBe(
          createHash('sha256').update(payload).digest('hex'),
        );
        expect(meta4?.hash?.chunkRoot).toMatch(/^[0-9a-f]{64}$/);
        expect(meta4?.hash?.snapshotStable).toBe(true);

        // Verify via verifyTranscriptPrefixWithRust (with >= 9 full 128 KiB chunks -> exercises AVX2 8-way + remainder + tail)
        const verified = await verifyTranscriptPrefixWithRust(filePath, {
          prefixSize: payload.length,
          chunkSize: 128 * 1024,
          expectedChunkRoot: meta4!.hash!.chunkRoot!,
          requireTrailingNewline: true,
        });
        expect(verified).toEqual({ matched: true });

        // Mode B (--expected-sha256) parallel upgrade (--threads 4) must match --threads 1 and --emit-hash byte-for-byte
        const upgrade1 = await verifyTranscriptPrefixWithRust(filePath, {
          prefixSize: payload.length,
          chunkSize: 128 * 1024,
          expectedSha256: meta4!.hash!.sha256,
          requireTrailingNewline: true,
          threads: 1,
        });
        const upgrade4 = await verifyTranscriptPrefixWithRust(filePath, {
          prefixSize: payload.length,
          chunkSize: 128 * 1024,
          expectedSha256: meta4!.hash!.sha256,
          requireTrailingNewline: true,
          threads: 4,
        });
        expect(upgrade4).toEqual(upgrade1);
        expect(upgrade4?.matched).toBe(true);
        expect(upgrade4?.chunkRoot).toBe(meta4!.hash!.chunkRoot);
        expect(upgrade4?.linearMidstate).toBe(meta4!.hash!.linearMidstate);
        expect(upgrade4?.tailMidstate).toBe(meta4!.hash!.tailMidstate);
        expect(upgrade4?.fullChunkHashes).toBe(
          meta4!.hash!.deltaFullChunkHashes,
        );

        // Single-bit tamper inside AVX2 group, remainder full chunk, and tail chunk must fail
        for (const tamperOffset of [
          0,
          128 * 1024 * 7 + 33,
          128 * 1024 * 8 + 11,
          payload.length - 2,
          payload.length - 1,
        ]) {
          const mutated = Buffer.from(payload);
          mutated[tamperOffset] ^= 0x01;
          const mutPath = path.join(tmpDir, `mut-${tamperOffset}.jsonl`);
          fs.writeFileSync(mutPath, mutated);
          const mutRes = await verifyTranscriptPrefixWithRust(mutPath, {
            prefixSize: payload.length,
            chunkSize: 128 * 1024,
            expectedChunkRoot: meta4!.hash!.chunkRoot!,
            requireTrailingNewline: true,
          });
          expect(mutRes).toEqual({ matched: false });
        }

        // LineTooLarge parity on multi-threaded --emit-hash vs --threads 1
        let err1: number | undefined;
        let err4: number | undefined;
        try {
          await forEachPrunedTranscriptLine(
            filePath,
            {
              startOffset: 0,
              endOffset: payload.length,
              maxLineBytes: 70 * 1024,
              threads: 1,
              emitHash: true,
            },
            () => {},
          );
        } catch (e) {
          expect(e).toBeInstanceOf(RustTranscriptLineTooLargeError);
          err1 = (e as RustTranscriptLineTooLargeError).measuredBytes;
        }
        try {
          await forEachPrunedTranscriptLine(
            filePath,
            {
              startOffset: 0,
              endOffset: payload.length,
              maxLineBytes: 70 * 1024,
              threads: 4,
              emitHash: true,
            },
            () => {},
          );
        } catch (e) {
          expect(e).toBeInstanceOf(RustTranscriptLineTooLargeError);
          err4 = (e as RustTranscriptLineTooLargeError).measuredBytes;
        }
        expect(err1).toBeGreaterThan(70 * 1024);
        expect(err4).toBe(err1);

        // Symlink refusal in verify-prefix returns undefined cleanly
        if (process.platform !== 'win32') {
          const symPath = path.join(tmpDir, 'sym.jsonl');
          fs.symlinkSync(filePath, symPath);
          const symRes = await verifyTranscriptPrefixWithRust(symPath, {
            prefixSize: payload.length,
            chunkSize: 128 * 1024,
            expectedChunkRoot: meta4!.hash!.chunkRoot!,
          });
          expect(symRes).toBeUndefined();
        }

        // Protocol hardening: missing, duplicate, malformed, or trailing-data #hash trailers all fail closed
        const mockTrailerCases = [
          // Missing #hash when emitHash: true
          {
            emitHash: true,
            lines: [
              '{"version":1,"bytesRead":14,"endsWithNewline":true}',
              '0\t13\t{"uuid":"u1"}',
            ],
          },
          // Unexpected #hash when emitHash: false
          {
            emitHash: false,
            lines: [
              '{"version":1,"bytesRead":14,"endsWithNewline":true}',
              `#hash\t${JSON.stringify({ version: 1, sha256: 'a'.repeat(64), linearMidstate: `${'0'.repeat(64)}:0:`, chunkSize: 1024, deltaFullChunkHashes: '', tailMidstate: `${'0'.repeat(64)}:0:`, snapshotStable: true })}`,
            ],
          },
          // Record line appearing AFTER #hash trailer
          {
            emitHash: true,
            lines: [
              '{"version":1,"bytesRead":14,"endsWithNewline":true}',
              `#hash\t${JSON.stringify({ version: 1, sha256: 'a'.repeat(64), linearMidstate: `${'0'.repeat(64)}:0:`, chunkSize: 1024, deltaFullChunkHashes: '', tailMidstate: `${'0'.repeat(64)}:0:`, snapshotStable: true })}`,
              '0\t13\t{"uuid":"u1"}',
            ],
          },
          // Missing required snapshotStable boolean
          {
            emitHash: true,
            lines: [
              '{"version":1,"bytesRead":14,"endsWithNewline":true}',
              `#hash\t${JSON.stringify({ version: 1, sha256: 'a'.repeat(64), linearMidstate: `${'0'.repeat(64)}:0:`, chunkSize: 1024, deltaFullChunkHashes: '', tailMidstate: `${'0'.repeat(64)}:0:` })}`,
            ],
          },
          // Malformed #hash trailer (non-hex sha256)
          {
            emitHash: true,
            lines: [
              '{"version":1,"bytesRead":14,"endsWithNewline":true}',
              `#hash\t${JSON.stringify({ version: 1, sha256: 'Z'.repeat(64), linearMidstate: `${'0'.repeat(64)}:0:`, chunkSize: 1024, deltaFullChunkHashes: '', tailMidstate: `${'0'.repeat(64)}:0:`, snapshotStable: true })}`,
            ],
          },
        ];
        for (const tc of mockTrailerCases) {
          setSessionScannerSpawnForTesting((() => {
            const proc = new EventEmitter() as EventEmitter & {
              stdout: PassThrough;
              stderr: PassThrough;
              kill: () => boolean;
              unref: () => void;
            };
            proc.stdout = new PassThrough();
            proc.stderr = new PassThrough();
            proc.kill = () => true;
            proc.unref = () => {};
            queueMicrotask(() => {
              proc.stdout.end(`${tc.lines.join('\n')}\n`);
              proc.stderr.end();
              proc.emit('close', 0, null);
            });
            return proc;
          }) as unknown as SessionScannerSpawn);
          const badMeta = await forEachPrunedTranscriptLine(
            filePath,
            {
              startOffset: 0,
              endOffset: 14,
              maxLineBytes: 1024,
              emitHash: tc.emitHash,
            },
            () => {},
          );
          expect(badMeta).toBeUndefined();
        }
        setSessionScannerSpawnForTesting(undefined);

        // R1-2: --require-trailing-newline negative witness (no trailing newline -> matched:false; without flag -> matched:true)
        const noNlBuf = payload.subarray(0, payload.length - 1);
        const noNlPath = path.join(tmpDir, 'no-trailing-nl.jsonl');
        fs.writeFileSync(noNlPath, noNlBuf);
        const noNlMeta = await forEachPrunedTranscriptLine(
          noNlPath,
          {
            startOffset: 0,
            endOffset: noNlBuf.length,
            maxLineBytes: 32 * 1024 * 1024,
            threads: 4,
            emitHash: true,
            chunkSize: 128 * 1024,
          },
          () => {},
        );
        expect(noNlMeta?.endsWithNewline).toBe(false);
        expect(
          await verifyTranscriptPrefixWithRust(noNlPath, {
            prefixSize: noNlBuf.length,
            chunkSize: 128 * 1024,
            expectedChunkRoot: noNlMeta!.hash!.chunkRoot!,
            requireTrailingNewline: true,
          }),
        ).toEqual({ matched: false });
        expect(
          await verifyTranscriptPrefixWithRust(noNlPath, {
            prefixSize: noNlBuf.length,
            chunkSize: 128 * 1024,
            expectedChunkRoot: noNlMeta!.hash!.chunkRoot!,
            requireTrailingNewline: false,
          }),
        ).toEqual({ matched: true });

        // R1-21: Parallel --emit-hash (>=1 MiB, threads:4) without trailing newline must emit final_tail identically to threads:1
        const noNlOut1: string[] = [];
        const noNlOut4: string[] = [];
        const noNlMeta1 = await forEachPrunedTranscriptLine(
          noNlPath,
          {
            startOffset: 0,
            endOffset: noNlBuf.length,
            maxLineBytes: 32 * 1024 * 1024,
            threads: 1,
            emitHash: true,
            chunkSize: 128 * 1024,
          },
          (text, offset, length) => {
            noNlOut1.push(`${offset}:${length}:${text}`);
          },
        );
        const noNlMeta4 = await forEachPrunedTranscriptLine(
          noNlPath,
          {
            startOffset: 0,
            endOffset: noNlBuf.length,
            maxLineBytes: 32 * 1024 * 1024,
            threads: 4,
            emitHash: true,
            chunkSize: 128 * 1024,
          },
          (text, offset, length) => {
            noNlOut4.push(`${offset}:${length}:${text}`);
          },
        );
        expect(noNlOut4).toEqual(noNlOut1);
        expect(noNlOut4).toHaveLength(65);
        expect(noNlOut4[noNlOut4.length - 1]).toContain('"eh-64"');
        expect(noNlMeta4).toEqual(noNlMeta1);
        expect(noNlMeta4?.endsWithNewline).toBe(false);

        // R1-3: Production shape prefixSize < fileLen (tamper past prefixSize still matches; tamper inside fails)
        const shortPrefixEnd = payload.indexOf('\n', 512 * 1024) + 1;
        expect(shortPrefixEnd).toBeGreaterThan(512 * 1024);
        expect(shortPrefixEnd).toBeLessThan(payload.length - 1024);
        const shortMeta = await forEachPrunedTranscriptLine(
          filePath,
          {
            startOffset: 0,
            endOffset: shortPrefixEnd,
            maxLineBytes: 32 * 1024 * 1024,
            threads: 4,
            emitHash: true,
            chunkSize: 128 * 1024,
          },
          () => {},
        );
        const tailMutated = Buffer.from(payload);
        tailMutated[shortPrefixEnd + 10] ^= 0x01;
        const tailMutPath = path.join(tmpDir, 'tail-mutated.jsonl');
        fs.writeFileSync(tailMutPath, tailMutated);
        expect(
          await verifyTranscriptPrefixWithRust(tailMutPath, {
            prefixSize: shortPrefixEnd,
            chunkSize: 128 * 1024,
            expectedChunkRoot: shortMeta!.hash!.chunkRoot!,
            requireTrailingNewline: true,
          }),
        ).toEqual({ matched: true });
        const insideMutated = Buffer.from(payload);
        insideMutated[shortPrefixEnd - 10] ^= 0x01;
        const insideMutPath = path.join(tmpDir, 'inside-mutated.jsonl');
        fs.writeFileSync(insideMutPath, insideMutated);
        expect(
          await verifyTranscriptPrefixWithRust(insideMutPath, {
            prefixSize: shortPrefixEnd,
            chunkSize: 128 * 1024,
            expectedChunkRoot: shortMeta!.hash!.chunkRoot!,
            requireTrailingNewline: true,
          }),
        ).toEqual({ matched: false });

        // R1-20: Mid-grid startOffset with initialTailMidstate must report identical LineTooLarge measuredBytes on threads 1 vs 4
        const r20PrefixLen = 1000;
        const r20Prefix = Buffer.alloc(r20PrefixLen, 0x61);
        r20Prefix[r20PrefixLen - 1] = 0x0a;
        const r20LongLine = Buffer.from(
          `${JSON.stringify({ uuid: 'r20', text: 'R'.repeat(160 * 1024) })}\n`,
          'utf8',
        );
        const r20Fill = Buffer.alloc(1100 * 1024, 0x62);
        r20Fill[r20Fill.length - 1] = 0x0a;
        const r20Path = path.join(tmpDir, 'r20-grid.jsonl');
        const r20Buf = Buffer.concat([r20Prefix, r20LongLine, r20Fill]);
        fs.writeFileSync(r20Path, r20Buf);
        const r20BaseMeta = await forEachPrunedTranscriptLine(
          r20Path,
          {
            startOffset: 0,
            endOffset: r20PrefixLen,
            maxLineBytes: 32 * 1024 * 1024,
            threads: 1,
            emitHash: true,
            chunkSize: 65536,
          },
          () => {},
        );
        let r20Err1: number | undefined;
        let r20Err4: number | undefined;
        try {
          await forEachPrunedTranscriptLine(
            r20Path,
            {
              startOffset: r20PrefixLen,
              endOffset: r20Buf.length,
              maxLineBytes: 70000,
              threads: 1,
              emitHash: true,
              chunkSize: 65536,
              initialLinearMidstate: r20BaseMeta!.hash!.linearMidstate,
              initialTailMidstate: r20BaseMeta!.hash!.tailMidstate,
            },
            () => {},
          );
        } catch (e) {
          expect(e).toBeInstanceOf(RustTranscriptLineTooLargeError);
          r20Err1 = (e as RustTranscriptLineTooLargeError).measuredBytes;
        }
        try {
          await forEachPrunedTranscriptLine(
            r20Path,
            {
              startOffset: r20PrefixLen,
              endOffset: r20Buf.length,
              maxLineBytes: 70000,
              threads: 4,
              emitHash: true,
              chunkSize: 65536,
              initialLinearMidstate: r20BaseMeta!.hash!.linearMidstate,
              initialTailMidstate: r20BaseMeta!.hash!.tailMidstate,
            },
            () => {},
          );
        } catch (e) {
          expect(e).toBeInstanceOf(RustTranscriptLineTooLargeError);
          r20Err4 = (e as RustTranscriptLineTooLargeError).measuredBytes;
        }
        expect(r20Err1).toBe(131072);
        expect(r20Err4).toBe(r20Err1);

        // R1-23, R1-24, R1-26: Direct helper CLI argument-validation contracts (clean exit 2, never panic, no cross-subcommand flag bleed)
        const helperBin = resolveSessionScanner()!;
        const r23Res = spawnSync(
          helperBin,
          [
            'prune-transcript',
            filePath,
            '--start-offset',
            '5',
            '--chunk-size',
            '0',
            '--initial-tail-midstate',
            `${'0'.repeat(64)}:5:${'00'.repeat(5)}`,
          ],
          { encoding: 'utf8' },
        );
        expect(r23Res.status).toBe(2);
        expect(r23Res.stderr).not.toContain('panicked');

        const r24NoDigest = spawnSync(
          helperBin,
          ['verify-prefix', filePath, '--prefix-size', '64'],
          { encoding: 'utf8' },
        );
        expect(r24NoDigest.status).toBe(2);
        const r24BothDigests = spawnSync(
          helperBin,
          [
            'verify-prefix',
            filePath,
            '--prefix-size',
            '64',
            '--expected-chunk-root',
            'a'.repeat(64),
            '--expected-sha256',
            'a'.repeat(64),
          ],
          { encoding: 'utf8' },
        );
        expect(r24BothDigests.status).toBe(2);
        const r24BadHex = spawnSync(
          helperBin,
          [
            'verify-prefix',
            filePath,
            '--prefix-size',
            '64',
            '--expected-chunk-root',
            'not-hex',
          ],
          { encoding: 'utf8' },
        );
        expect(r24BadHex.status).toBe(2);

        const r26WrongPruneFlag = spawnSync(
          helperBin,
          ['prune-transcript', filePath, '--expected-sha256', 'a'.repeat(64)],
          { encoding: 'utf8' },
        );
        expect(r26WrongPruneFlag.status).toBe(2);
        expect(r26WrongPruneFlag.stdout).toBe('');
        const r26WrongVerifyFlag = spawnSync(
          helperBin,
          [
            'verify-prefix',
            filePath,
            '--prefix-size',
            '64',
            '--expected-sha256',
            'a'.repeat(64),
            '--emit-hash',
          ],
          { encoding: 'utf8' },
        );
        expect(r26WrongVerifyFlag.status).toBe(2);
        expect(r26WrongVerifyFlag.stdout).toBe('');

        // R1-7: verifyTranscriptPrefixWithRust protocol-error fail-closed contract
        const mockVerifyCases: Array<{
          err: NodeJS.ErrnoException | null;
          stdout: string;
        }> = [
          { err: null, stdout: '' },
          { err: null, stdout: 'not-json' },
          { err: null, stdout: '{"version":2,"matched":true}\n' },
          {
            err: null,
            stdout:
              '{"version":1,"matched":true,"linearMidstate":"0000000000000000000000000000000000000000000000000000000000000000:0:"}\n',
          },
          {
            err: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }),
            stdout: '',
          },
        ];
        for (const mc of mockVerifyCases) {
          resetSessionScannerCacheForTesting();
          setSessionScannerExecFileForTesting(((
            _cmd: string,
            _args: readonly string[],
            _opts: unknown,
            cb: (err: Error | null, stdout: string) => void,
          ) => {
            cb(mc.err, mc.stdout);
          }) as unknown as SessionScannerExecFile);
          const res = await verifyTranscriptPrefixWithRust(filePath, {
            prefixSize: payload.length,
            expectedChunkRoot: meta4!.hash!.chunkRoot!,
          });
          expect(res).toBeUndefined();
        }
        resetSessionScannerCacheForTesting();
      } finally {
        setSessionScannerSpawnForTesting(undefined);
        resetSessionScannerCacheForTesting();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  },
);
