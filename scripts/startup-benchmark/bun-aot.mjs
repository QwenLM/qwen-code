/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Manual Linux benchmark. See docs/performance/bun-aot-evaluation.md for builds.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  makeRunEnvironment,
  processTree,
  quantiles,
  rssMb,
  runHeadless,
  runInteractive,
  startModelServer,
} from './lib.mjs';

const scenarios = {
  interactiveWarm: ['ttiMs', 'firstContentMs', 'rssMb'],
  headlessWarm: ['firstRequestMs', 'totalMs', 'peakRssMb'],
  headlessCold: ['firstRequestMs', 'totalMs', 'peakRssMb'],
  acpColdEmpty: [
    'initializeMs',
    'sessionNewMs',
    'totalToSessionNewMs',
    'initRssMb',
  ],
  acpColdFixture: [
    'initializeMs',
    'sessionNewMs',
    'totalToSessionNewMs',
    'initRssMb',
  ],
};

function targets({ repo, bun, canary, bin, interactive }, scenario) {
  const acp = scenario.startsWith('acp');
  const directory = scenario === 'interactiveWarm' ? interactive : bin;
  const args = acp
    ? ['--expose-gc', path.join(repo, 'dist/cli.js')]
    : [path.join(repo, 'scripts/cli-entry.js')];
  return {
    node: { command: process.execPath, args },
    'bun-1.4.5-jit': { command: bun, args },
    'bun-canary-jit': { command: canary, args },
    'bun-canary-bytecode': {
      command: path.join(directory, 'qwen-bytecode'),
      args: [],
    },
    'bun-canary-aot': { command: path.join(directory, 'qwen-aot'), args: [] },
  };
}

// Use the same worker entry as the direct ACP experiment, without a daemon
// or a standby worker. Stop each clock before taking the RSS sample or exiting,
// and report the combined time as their sum so the sample stays out of it.
export async function measureAcp({ command, args }, { cwd, env }) {
  const start = performance.now();
  const child = spawn(command, [...args, '--acp', '--experimental-acp'], {
    cwd,
    env: {
      ...env,
      QWEN_CODE_NO_RELAUNCH: 'true',
      NODE_COMPILE_CACHE: path.join(env.TMPDIR, 'node-compile-cache'),
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let failure;
  const closed = new Promise((resolve) => {
    child.on('error', (error) => {
      failure = error;
    });
    child.stdin.on('error', (error) => {
      failure = error;
    });
    child.once('close', resolve);
  });
  const timer = setTimeout(() => {
    failure = new Error('ACP worker timed out');
    child.kill('SIGKILL');
  }, 60_000);
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  async function request(id, method, params) {
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n',
    );
    for (;;) {
      const { value, done } = await lines.next();
      if (done) throw failure ?? new Error(`ACP closed during ${method}`);
      const response = JSON.parse(value);
      if (response.id === undefined) continue;
      assert.equal(response.id, id);
      if (response.error)
        throw new Error(`${method}: ${response.error.message}`);
      return response.result;
    }
  }
  try {
    const init = await request(1, 'initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
    });
    const initializeMs = performance.now() - start;
    assert.equal(init.protocolVersion, 1);
    const initRssMb = rssMb(processTree(child.pid).map((p) => p.pid));
    const sessionStart = performance.now();
    const session = await request(2, 'session/new', { cwd, mcpServers: [] });
    const end = performance.now();
    assert.ok(session.sessionId, 'Missing ACP session ID');
    child.stdin.end();
    const code = await closed;
    if (failure) throw failure;
    assert.equal(code, 0, 'ACP worker did not exit cleanly');
    const sessionNewMs = end - sessionStart;
    return {
      exePath: path.basename(command),
      initializeMs,
      sessionNewMs,
      totalToSessionNewMs: initializeMs + sessionNewMs,
      initRssMb,
    };
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await closed;
  }
}

async function measure(target, run, scenario, modelServer) {
  if (scenario.startsWith('acp')) return measureAcp(target, run);
  if (scenario === 'interactiveWarm') {
    const { ttiMs, firstContentMs, promptMs, rssMb, screenChanged } =
      await runInteractive({ ...target, cwd: run.cwd, env: run.env });
    return { ttiMs, firstContentMs, promptMs, rssMb, screenChanged };
  }
  const { exitCode, firstRequestMs, totalMs, peakRssMb } = await runHeadless({
    command: target.command,
    args: [...target.args, '-p', 'say hi'],
    cwd: run.cwd,
    env: run.env,
    runId: run.runId,
    modelServer,
  });
  assert.equal(exitCode, 0, 'Headless CLI failed');
  assert.ok(
    Number.isFinite(firstRequestMs),
    'No request reached the model stub',
  );
  return { firstRequestMs, totalMs, peakRssMb };
}

function summarize(rows, metrics) {
  const valid = rows.filter((row) => !row.error);
  const result = { failures: rows.length - valid.length };
  if (!valid.length) return result;
  for (const key of metrics) {
    const values = valid.map((row) => row[key]);
    result[key] = {
      n: values.length,
      min: Math.min(...values),
      ...quantiles(values),
      max: Math.max(...values),
      mean: values.reduce((a, b) => a + b, 0) / values.length,
    };
  }
  if ('screenChanged' in valid[0]) {
    result.screenChangedCount = valid.filter((row) => row.screenChanged).length;
  }
  if (valid[0].exePath) result.exePath = valid[0].exePath;
  return result;
}

export async function runMatrix(options, sample) {
  const { rounds, warmup } = options;
  const results = {};
  for (const [scenario, metrics] of Object.entries(scenarios)) {
    const cold = !scenario.endsWith('Warm');
    const samples = {};
    const order = [];
    const entry = { cachePolicy: cold ? 'cold' : 'warm', samples, order };
    if (scenario.startsWith('acp')) entry.standbyHits = 0;
    results[scenario] = entry;
    const arms = targets(options, scenario);
    const names = Object.keys(arms);
    for (let i = -warmup; i < rounds; i++) {
      const index = i < 0 ? 0 : i % names.length;
      const rotated = names.slice(index).concat(names.slice(0, index));
      if (i >= 0) order.push(rotated);
      for (const name of rotated) {
        const rows = (samples[name] ??= []);
        try {
          const row = await sample(scenario, name, arms[name], cold);
          for (const metric of metrics)
            assert.ok(Number.isFinite(row[metric]), metric);
          if (i >= 0) rows.push({ round: i + 1, ...row });
        } catch (error) {
          if (i < 0)
            throw new Error(`${scenario}/${name} warmup failed`, {
              cause: error,
            });
          rows.push({ round: i + 1, error: String(error) });
        }
      }
    }
    entry.summary = Object.fromEntries(
      names.map((name) => [name, summarize(samples[name], metrics)]),
    );
  }
  return results;
}

async function main() {
  const { values } = parseArgs({
    options: {
      repo: { type: 'string', default: '.' },
      bun: { type: 'string' },
      canary: { type: 'string' },
      bin: { type: 'string' },
      interactive: { type: 'string' },
      json: { type: 'string' },
      rounds: { type: 'string', default: '20' },
      warmup: { type: 'string', default: '2' },
    },
  });
  assert.equal(
    process.platform,
    'linux',
    'The RSS sampler requires Linux /proc',
  );
  for (const key of ['repo', 'bun', 'canary', 'bin', 'interactive', 'json']) {
    assert.ok(values[key], `Missing --${key}`);
    values[key] = path.resolve(values[key]);
  }
  const rounds = Number(values.rounds);
  const warmup = Number(values.warmup);
  assert.ok(Number.isSafeInteger(rounds) && rounds > 0);
  assert.ok(Number.isSafeInteger(warmup) && warmup >= 0);
  assert.ok(!fs.existsSync(values.json), 'Choose a new output file');
  for (const scenario of Object.keys(scenarios)) {
    for (const { command, args } of Object.values(targets(values, scenario))) {
      fs.accessSync(command, fs.constants.X_OK);
      if (args.length) fs.accessSync(args.at(-1), fs.constants.R_OK);
    }
  }
  const version = (cmd) =>
    execFileSync(cmd, ['--revision'], { encoding: 'utf8' }).trim();
  const metadata = {
    commit: execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: values.repo,
      encoding: 'utf8',
    }).trim(),
    utcStartedAt: new Date().toISOString(),
    host: {
      platform: process.platform,
      arch: process.arch,
      release: os.release(),
      cpus: os.cpus().length,
      cpuModel: os.cpus()[0].model,
      totalMemoryBytes: os.totalmem(),
    },
    runtimes: {
      node: process.version,
      bun145: version(values.bun),
      bunCanary: version(values.canary),
    },
    renderer: 'ink',
    rounds,
    warmup,
  };
  assert.match(
    metadata.runtimes.bun145,
    /^1\.4\.5\b/,
    'Expected Bun 1.4.5 for the stable arm',
  );
  assert.match(
    metadata.runtimes.bunCanary,
    /canary/,
    'Expected the AOT canary runtime',
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-aot-'));
  let fixture;
  let completed = 0;
  const modelServer = await startModelServer();
  try {
    const results = await runMatrix(
      { ...values, rounds, warmup },
      async (scenario, name, target, cold) => {
        const run = makeRunEnvironment({
          root,
          modelServer,
          renderer: metadata.renderer,
          cold,
          tmpDir: cold ? undefined : path.join(root, scenario, name),
        });
        try {
          if (scenario === 'acpColdFixture') {
            const dir = path.join(run.dir, 'fixture');
            const script = fileURLToPath(
              new URL(
                '../benchmarks/acp-first-session/fixture.mjs',
                import.meta.url,
              ),
            );
            const workload = execFileSync(
              process.execPath,
              [script, dir, path.join(values.repo, 'dist')],
              { encoding: 'utf8' },
            );
            fixture = JSON.parse(workload);
            run.cwd = path.join(dir, 'workspace');
            run.env.HOME = path.join(dir, 'home');
            run.env.QWEN_HOME = path.join(run.env.HOME, '.qwen');
          }
          return await measure(target, run, scenario, modelServer);
        } finally {
          fs.rmSync(run.dir, { recursive: true, force: true, maxRetries: 3 });
          if (++completed % 5 === 0)
            process.stderr.write(
              `${scenario}: ${completed} launches including warmups\n`,
            );
        }
      },
    );
    results.acpColdFixture.fixture = fixture;
    metadata.utcCompletedAt = new Date().toISOString();
    const data = {
      schemaVersion: 1,
      issue: 21268,
      metadata,
      [`checkpoint4Interleaved${rounds}Rounds`]: results,
    };
    fs.writeFileSync(values.json, JSON.stringify(data, null, 2) + '\n', {
      flag: 'wx',
    });
    const failures = Object.values(results)
      .flatMap((s) => Object.values(s.summary))
      .reduce((sum, arm) => sum + arm.failures, 0);
    console.log(
      `${rounds * 25} samples, ${failures} failures. Results in ${values.json}`,
    );
    if (failures) process.exitCode = 1;
  } finally {
    await modelServer.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
