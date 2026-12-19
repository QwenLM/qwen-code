/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMatrix } from '../startup-benchmark/bun-aot.mjs';
import {
  makeRunEnvironment,
  parseStrace,
  quantiles,
  resolveLaunchCommand,
} from '../startup-benchmark/lib.mjs';

const sizes = {
  '/q/cli-entry.js': 10,
  '/q/cli.js': 100,
  '/q/chunk.js': 1000,
  '/npm/npm-cli.js': 5,
};
const fileSize = (file) => sizes[file];

describe('parseStrace', () => {
  const trace = [
    '100 1000.000 execve("/usr/bin/node", ["node", "/q/cli-entry.js"], 0x1 /* 6 vars */) = 0',
    '100 1000.010 openat(AT_FDCWD, "/q/cli-entry.js", O_RDONLY|O_CLOEXEC) = 17',
    '100 1000.020 openat(AT_FDCWD, "/q/cli.js", O_RDONLY|O_CLOEXEC) = 18',
    '100 1000.030 openat(AT_FDCWD, "/q/cli.js", O_RDONLY|O_CLOEXEC) = 18',
    '100 1000.040 openat(AT_FDCWD, "/q/missing.js", O_RDONLY|O_CLOEXEC) = -1 ENOENT (No such file or directory)',
    '100 1000.050 openat(AT_FDCWD, "/q/settings.json", O_RDONLY|O_CLOEXEC) = 19',
    '101 1000.100 execve("/usr/local/bin/node", ["node", "/q/cli.js"], 0x2 /* 7 vars */) = -1 ENOENT (No such file or directory)',
    '101 1000.110 execve("/usr/bin/node", ["node", "/q/cli.js"], 0x2 /* 7 vars */) = 0',
    '101 1000.120 openat(AT_FDCWD, "/q/cli.js", O_RDONLY|O_CLOEXEC) = 17',
    '101 1000.130 openat(AT_FDCWD, "/q/chunk.js", O_RDONLY|O_CLOEXEC) = 18',
    '102 1000.200 execve("/usr/bin/git", ["git", "status"], 0x3 /* 7 vars */) = 0',
    '103 1005.000 execve("/usr/bin/node", ["node", "/npm/npm-cli.js"], 0x4 /* 7 vars */) = 0',
    '103 1005.010 openat(AT_FDCWD, "/npm/npm-cli.js", O_RDONLY|O_CLOEXEC) = 17',
  ].join('\n');

  it('counts Node images and the JavaScript each one opened, once per file', () => {
    expect(parseStrace(trace, Infinity, fileSize)).toEqual({
      nodeProcesses: 3,
      jsBytes: 10 + 100 + 100 + 1000 + 5,
    });
  });

  it('stops at the cutoff', () => {
    expect(parseStrace(trace, 1001_000, fileSize)).toEqual({
      nodeProcesses: 2,
      jsBytes: 10 + 100 + 100 + 1000,
    });
  });

  it('counts the selected runtime images and only their JavaScript', () => {
    const bunTrace = [
      '200 2000.000 execve("/opt/bun/bin/bun", ["bun", "/q/cli.js"], 0x1 /* 6 vars */) = 0',
      '200 2000.010 openat(AT_FDCWD, "/q/cli.js", O_RDONLY|O_CLOEXEC) = 17',
      '201 2000.020 execve("/usr/bin/node", ["node", "/q/cli.js"], 0x2 /* 6 vars */) = 0',
      '201 2000.025 openat(AT_FDCWD, "/q/chunk.js", O_RDONLY|O_CLOEXEC) = 17',
      '202 2000.030 execve("/opt/bun/bin/bun", ["bun", "/q/cli.js"], 0x3 /* 6 vars */) = 0',
      '202 2000.040 openat(AT_FDCWD, "/npm/npm-cli.js", O_RDONLY|O_CLOEXEC) = 17',
    ].join('\n');
    expect(parseStrace(bunTrace, Infinity, fileSize, new Set(['bun']))).toEqual(
      { nodeProcesses: 2, jsBytes: 100 + 5 },
    );
  });
});

describe('makeRunEnvironment', () => {
  const modelServer = { baseUrl: (runId) => `http://127.0.0.1:1/${runId}` };
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-bench-test-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  const layout = (run) => {
    const qwenDir = path.join(run.env.HOME, '.qwen');
    const dotenv = path.join(qwenDir, '.env');
    return {
      settings: JSON.parse(
        fs.readFileSync(path.join(qwenDir, 'settings.json'), 'utf8'),
      ),
      dotenv: fs.existsSync(dotenv) ? fs.readFileSync(dotenv, 'utf8') : null,
    };
  };

  it('exports the model credentials in the shell by default', () => {
    const run = makeRunEnvironment({ root, modelServer });
    expect(run.env.OPENAI_API_KEY).toBe('bench-key');
    expect(run.env.OPENAI_BASE_URL).toBe(`http://127.0.0.1:1/${run.runId}`);
    const { settings, dotenv } = layout(run);
    expect(settings.env).toBeUndefined();
    expect(dotenv).toBeNull();
  });

  it('puts them in the settings env block for credentials: settings', () => {
    const run = makeRunEnvironment({
      root,
      modelServer,
      credentials: 'settings',
    });
    expect(run.env.OPENAI_API_KEY).toBeUndefined();
    expect(run.env.OPENAI_BASE_URL).toBeUndefined();
    const { settings, dotenv } = layout(run);
    expect(settings.env).toEqual({
      OPENAI_API_KEY: 'bench-key',
      OPENAI_BASE_URL: `http://127.0.0.1:1/${run.runId}`,
    });
    expect(dotenv).toBeNull();
  });

  it('puts them in ~/.qwen/.env for credentials: dotenv', () => {
    const run = makeRunEnvironment({
      root,
      modelServer,
      credentials: 'dotenv',
    });
    expect(run.env.OPENAI_API_KEY).toBeUndefined();
    const { settings, dotenv } = layout(run);
    expect(settings.env).toBeUndefined();
    expect(dotenv).toBe(
      `OPENAI_API_KEY=bench-key\nOPENAI_BASE_URL=http://127.0.0.1:1/${run.runId}\n`,
    );
  });

  it('rejects an unknown credentials source', () => {
    expect(() =>
      makeRunEnvironment({ root, modelServer, credentials: 'vault' }),
    ).toThrow(/credentials must be one of/);
  });

  it('pins the renderer and cold/warm Bun transpiler cache policy', () => {
    const warm = makeRunEnvironment({
      root,
      modelServer,
      tmpDir: path.join(root, 'shared-tmp'),
      renderer: 'ink',
      cold: false,
    });
    expect(warm.env.QWEN_TUI_RENDERER).toBe('ink');
    expect(warm.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH).toBe(
      path.join(root, 'shared-tmp', 'bun-transpiler-cache'),
    );

    const cold = makeRunEnvironment({
      root,
      modelServer,
      tmpDir: path.join(root, 'shared-tmp'),
      renderer: 'opentui',
      cold: true,
    });
    expect(cold.env.QWEN_TUI_RENDERER).toBe('opentui');
    // Empty and writable, not disabled, and never the pinned warm directory: a
    // cold arm has to pay cache population like Node's compile cache does.
    expect(cold.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH).toBe(
      path.join(root, cold.runId, 'bun-transpiler-cache'),
    );
  });

  it('rejects an unknown renderer', () => {
    expect(() =>
      makeRunEnvironment({ root, modelServer, renderer: 'curses' }),
    ).toThrow(/renderer must be one of/);
  });
});

describe('resolveLaunchCommand', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-launch-test-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('launches JavaScript scripts with the current Node binary by default', () => {
    const script = path.join(root, 'cli-entry.js');
    fs.writeFileSync(script, '#!/usr/bin/env node\n');
    fs.chmodSync(script, 0o755);
    expect(resolveLaunchCommand(script)).toEqual({
      command: process.execPath,
      args: [script],
    });
  });

  it('honors an explicit runtime override for scripts', () => {
    const script = path.join(root, 'cli-entry.js');
    fs.writeFileSync(script, '');
    expect(
      resolveLaunchCommand(script, { runtime: '/usr/local/bin/bun' }),
    ).toEqual({
      command: '/usr/local/bin/bun',
      args: [script],
    });
  });

  it('resolves a relative runtime before the launcher changes directory', () => {
    const script = path.join(root, 'cli-entry.js');
    fs.writeFileSync(script, '');
    expect(resolveLaunchCommand(script, { runtime: './tools/bun' })).toEqual({
      command: path.resolve('./tools/bun'),
      args: [script],
    });
    expect(resolveLaunchCommand(script, { runtime: 'bun' })).toEqual({
      command: 'bun',
      args: [script],
    });
  });

  it('launches compiled executables directly without a JS interpreter', () => {
    const bin = path.join(root, 'qwen-aot');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(bin, 0o755);
    expect(resolveLaunchCommand(bin)).toEqual({
      command: bin,
      args: [],
    });
  });

  it('throws when a non-script target is not executable', () => {
    const nonExec = path.join(root, 'qwen-aot');
    fs.writeFileSync(nonExec, 'data');
    fs.chmodSync(nonExec, 0o644);
    expect(() => resolveLaunchCommand(nonExec)).toThrow();
  });
});

describe('quantiles', () => {
  it('computes p50, p75, and p95 by linear interpolation', () => {
    const values = Array.from({ length: 21 }, (_, i) => i * 10);
    expect(quantiles(values)).toEqual({ p50: 100, p75: 150, p95: 190 });
    // Fractional indices: every quantile falls between two samples.
    expect(quantiles([0, 4, 8, 12, 16, 20])).toEqual({
      p50: 10,
      p75: 15,
      p95: 19,
    });
  });
});

describe('Bun AOT evaluation', () => {
  it('rotates all five arms, excludes warmups and isolates interactive builds', async () => {
    const calls = [];
    const matrix = await runMatrix(
      {
        repo: '/repo',
        bun: '/bun',
        canary: '/canary',
        bin: '/plain',
        interactive: '/ui',
        rounds: 20,
        warmup: 2,
      },
      async (scenario, name, target, cold) => {
        calls.push({ scenario, name, target, cold });
        const n = calls.length;
        return {
          ttiMs: n,
          firstContentMs: n,
          rssMb: n,
          screenChanged: false,
          firstRequestMs: n,
          totalMs: n,
          peakRssMb: n,
          initializeMs: n,
          sessionNewMs: n,
          totalToSessionNewMs: n,
          initRssMb: n,
        };
      },
    );
    expect(calls).toHaveLength(550);
    const entries = Object.values(matrix);
    expect(
      entries.flatMap((s) => Object.values(s.samples).flat()),
    ).toHaveLength(500);
    for (const entry of entries) {
      expect(entry.order[1]).toEqual([
        ...entry.order[0].slice(1),
        entry.order[0][0],
      ]);
      expect(entry.order[5]).toEqual(entry.order[0]);
      expect(entry.samples.node).toHaveLength(20);
    }
    expect(matrix.interactiveWarm.samples.node[0].ttiMs).toBe(11);
    expect(matrix.interactiveWarm.summary.node.ttiMs.n).toBe(20);
    const first = (scenario, name) =>
      calls.find((c) => c.scenario === scenario && c.name === name);
    expect(first('interactiveWarm', 'bun-canary-aot').target.command).toBe(
      '/ui/qwen-aot',
    );
    expect(first('headlessWarm', 'bun-canary-bytecode').target.command).toBe(
      '/plain/qwen-bytecode',
    );
    expect(first('headlessCold', 'node').cold).toBe(true);
    expect(first('headlessWarm', 'node').cold).toBe(false);
    expect(first('acpColdFixture', 'bun-canary-jit').target).toEqual({
      command: '/canary',
      args: ['--expose-gc', '/repo/dist/cli.js'],
    });
  });

  it('records failed measurements without mixing them into successful timings', async () => {
    const matrix = await runMatrix(
      {
        repo: '/repo',
        bin: '/plain',
        interactive: '/ui',
        rounds: 1,
        warmup: 0,
      },
      async () => {
        throw new Error('worker failed');
      },
    );
    expect(matrix.acpColdEmpty.summary.node).toEqual({ failures: 1 });
    expect(matrix.acpColdEmpty.samples.node).toEqual([
      { round: 1, error: 'Error: worker failed' },
    ]);
  });
});
