/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { copyManagedLocalRuntime } from '../managed-local-package.js';
import {
  parseWebShellReadyLine,
  resolveServerJar,
} from '../run-managed-local-smoke.mjs';
import { processTree, rssMb } from './lib.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const idleMs = 5000;
const AOT_SERVER_LOCAL_BUILD =
  'mvn -o -f packages/managed-agent-server/pom.xml -pl server-local -am -Pmanaged-local-aot package -DskipTests -Dcheckstyle.skip=true -Dspotbugs.skip=true';

export function resolveBenchmarkServerJar(rootDir = root) {
  let serverJar;
  try {
    serverJar = resolveServerJar({ root: rootDir, env: {} });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes('Managed server JAR not found')
    ) {
      throw new Error(
        `Managed server JAR not found under ${rootDir}. With Maven dependencies and the matching Java SDK already cached, build the AOT server-local JAR first with:\n  ${AOT_SERVER_LOCAL_BUILD}`,
      );
    }
    throw error;
  }
  if (!serverJar.includes(`${path.sep}server-local${path.sep}`)) {
    throw new Error(
      `Found ${serverJar}, but this benchmark needs the AOT server-local JAR. With Maven dependencies and the matching Java SDK already cached, build it first with:\n  ${AOT_SERVER_LOCAL_BUILD}`,
    );
  }
  return serverJar;
}

export function endpoint(mode, line) {
  if (mode === 'managed-only') return parseWebShellReadyLine(line) ?? undefined;
  const url = /^qwen serve listening on (http:\/\/127\.0\.0\.1:\d+) /u.exec(
    line,
  )?.[1];
  return url ? { url } : undefined;
}

async function healthy({ url, token }) {
  const response = await fetch(`${url}/health`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    redirect: 'error',
    signal: AbortSignal.timeout(2000),
  });
  if (response.status !== 200 && response.status !== 503)
    throw new Error(`Health probe returned ${response.status}`);
  const body = await response.json();
  return response.status === 200 && body.status === 'ok';
}

function archiveRss(pid, archive) {
  try {
    const smaps = fs.readFileSync(`/proc/${pid}/smaps`, 'utf8');
    let total = 0;
    const mappings = smaps.split(/(?=^[\da-f]+-[\da-f]+ )/m);
    for (const mapping of mappings) {
      const header = mapping.split('\n', 1)[0];
      const rss = /^Rss:\s+(\d+) kB$/m.exec(mapping);
      if (!/^[\da-f]+-[\da-f]+ /.test(header) || !rss) return null;
      if (header.endsWith(` ${archive}`)) total += Number(rss[1]);
    }
    return total;
  } catch {
    return null;
  }
}

async function observeCds(rootPid, cache, readyAt) {
  const deadline = performance.now() + 60000;
  const unknown =
    cache === 'cold'
      ? { training: 'unknown', archivePresent: null }
      : { archivePresent: null, hit: null, archiveRssKiB: null };
  let archivePresent = null;
  while (performance.now() < deadline) {
    const pids = processTree(rootPid).map((p) => p.pid);
    if (!pids.includes(rootPid)) return unknown;
    let trainer = false;
    const services = [];
    try {
      for (const pid of pids) {
        const args = fs
          .readFileSync(`/proc/${pid}/cmdline`, 'utf8')
          .split('\0');
        if (args.some((arg) => arg.startsWith('-XX:ArchiveClassesAtExit='))) {
          trainer = true;
          continue;
        }
        const jar = args[args.indexOf('-jar') + 1];
        if (
          path.basename(args[0]) === 'java' &&
          /^\/state\/data\/runtime-cache\/[^/]+\/app\/server\.jar$/.test(jar)
        ) {
          services.push({
            pid,
            // A path inside the Linux sandbox, whatever the host is.
            archive: path.posix.resolve(jar, '../../application.jsa'),
          });
        }
      }
      if (services.length !== 1) return unknown;
      const { pid, archive } = services[0];
      const stat = fs.lstatSync(archive, { throwIfNoEntry: false });
      archivePresent = !!stat?.isFile() && stat.size > 0;
      if (cache === 'warm') {
        const archiveRssKiB = archiveRss(pid, archive);
        return {
          archivePresent,
          archiveRssKiB,
          hit: archiveRssKiB === null ? null : archiveRssKiB > 0,
        };
      }
    } catch (error) {
      if (cache === 'warm' || error.code !== 'ENOENT') return unknown;
      await delay(250);
      continue;
    }
    // Only the fresh cold state makes publication evidence of this run's training.
    if (performance.now() >= deadline) break;
    if (archivePresent && !trainer) {
      const rssMiB = rssMb(pids);
      const sampledAt = performance.now();
      if (sampledAt >= deadline) break;
      if (!rssMiB) throw new Error('Missing post-CDS RSS');
      return {
        training: 'completed',
        archivePresent,
        afterReadyMs: Math.round(sampledAt - readyAt),
        rssMiB,
        processes: pids.length,
      };
    }
    await delay(250);
  }
  if (cache !== 'cold' || archivePresent === null) return unknown;
  return { training: 'timeout', archivePresent };
}

export async function measure(mode, cdsCache) {
  const args = [
    '/app/dist/cli.js',
    'serve',
    '--hostname',
    '127.0.0.1',
    '--port',
    '0',
  ];
  if (mode === 'managed-only')
    args.push(
      '--managed',
      '--managed-only',
      '--managed-data-dir',
      '/state/data',
    );
  const start = performance.now();
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  let sample, code, signal;
  try {
    let managedOnly = false;
    for await (const line of lines) {
      if (line.startsWith('Mode: managed-only ')) managedOnly = true;
      const url = endpoint(mode, line);
      if (!url) continue;
      if (mode === 'managed-only' && !managedOnly)
        throw new Error('Expected managed-only mode');
      while (!(await healthy(url))) await delay(50);
      const readyMs = Math.round(performance.now() - start);
      await delay(idleMs);
      const pids = processTree(child.pid).map((p) => p.pid);
      const idleRssMiB = rssMb(pids);
      if (!pids.includes(child.pid) || !idleRssMiB || !(await healthy(url)))
        throw new Error('Not healthy at idle');
      sample = { readyMs, idleRssMiB, processes: pids.length };
      if (mode === 'managed-only' && cdsCache) {
        sample.cds = await observeCds(child.pid, cdsCache, start + readyMs);
        if (!(await healthy(url)))
          throw new Error('Not healthy after CDS observation');
      }
      break;
    }
    if (!sample) throw new Error('No ready line');
  } finally {
    lines.close();
    child.stdout.resume();
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
    [code, signal] = await exit;
    clearTimeout(timer);
  }
  if (code !== 0) throw new Error(`CLI shutdown failed (${signal ?? code})`);
  return sample;
}

export function sandboxArgs(state, runtime, java, mode, cdsCache) {
  const mounts = [
    ['/usr', '/usr'],
    ['/lib', '/lib'],
    ['/bin', '/bin'],
    [path.join(runtime, '../etc'), '/etc'],
    [process.execPath, '/node/bin/node'],
    [java, '/jdk'],
    [runtime, '/runtime'],
    ...[
      'dist',
      'node_modules',
      'package.json',
      'scripts/startup-benchmark',
      'scripts/managed-local-package.js',
      'scripts/run-managed-local-smoke.mjs',
    ].map((file) => [path.join(root, file), `/app/${file}`]),
  ];
  return [
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    ...mounts.flatMap(([src, dest]) => ['--ro-bind', src, dest]),
    '--ro-bind-try',
    '/lib64',
    '/lib64',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--bind',
    state,
    '/state',
    '--chdir',
    '/state/project',
    '/node/bin/node',
    '--input-type=module',
    '-e',
    "import {measure} from '/app/scripts/startup-benchmark/serve-pair.mjs'; console.log(JSON.stringify(await measure(process.argv[1], process.argv[2])))",
    mode,
    ...(cdsCache ? [cdsCache] : []),
  ];
}

export async function runPairs(base, sample) {
  const samples = [];
  for (const mode of ['legacy', 'managed-only']) {
    const state = path.join(base, mode);
    for (const dir of ['home', 'qwen', 'project']) {
      fs.mkdirSync(path.join(state, dir), { recursive: true });
    }
    for (const cache of ['cold', 'warm']) {
      samples.push({ mode, cache, ...(await sample(state, mode, cache)) });
    }
  }
  return samples;
}

async function run() {
  if (process.platform !== 'linux' || !process.env.JAVA_HOME)
    throw new Error('Requires Linux, bwrap and JAVA_HOME pointing to JDK 21');
  const java = fs.realpathSync(process.env.JAVA_HOME);
  if (
    !/^JAVA_VERSION="21[."]/m.test(
      fs.readFileSync(path.join(java, 'release'), 'utf8'),
    )
  )
    throw new Error('Set JAVA_HOME to JDK 21');
  fs.accessSync(path.join(java, 'bin/java'), fs.constants.X_OK);
  fs.accessSync(path.join(root, 'dist/cli.js'));
  const serverJar = resolveBenchmarkServerJar();
  const version = JSON.parse(
    fs.readFileSync(path.join(root, 'package.json'), 'utf8'),
  ).version;
  const base = fs.mkdtempSync('/tmp/qwen-serve-pair-');
  const controller = new AbortController();
  const abort = () => controller.abort();
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  for (const signal of signals) process.on(signal, abort);
  try {
    // The JVM checks directory ownership by username. Never mount host accounts.
    fs.mkdirSync(path.join(base, 'etc'));
    fs.writeFileSync(
      path.join(base, 'etc/passwd'),
      `bench:x:${process.getuid()}:${process.getgid()}::/state/home:/bin/sh\n`,
    );
    fs.writeFileSync(
      path.join(base, 'etc/machine-id'),
      randomUUID().replaceAll('-', '') + '\n',
    );
    fs.writeFileSync(path.join(base, 'etc/hosts'), '127.0.0.1 localhost\n');
    const runtime = path.join(base, 'runtime');
    copyManagedLocalRuntime({
      destination: runtime,
      serverJar,
      version,
      target: `linux-${process.arch}`,
      runtime: 'node',
    });
    const samples = await runPairs(base, async (state, mode, cache) => {
      console.error(`${mode} ${cache}`);
      controller.signal.throwIfAborted();
      const sandbox = spawn(
        '/usr/bin/bwrap',
        sandboxArgs(
          state,
          runtime,
          java,
          mode,
          process.argv.includes('--post-cds') ? cache : undefined,
        ),
        {
          timeout: 210000,
          killSignal: 'SIGKILL',
          stdio: ['ignore', 'pipe', 'inherit'],
          env: {
            PATH: '/node/bin:/jdk/bin:/usr/bin:/bin',
            JAVA_HOME: '/jdk',
            HOME: '/state/home',
            QWEN_HOME: '/state/qwen',
            QWEN_MANAGED_LOCAL_RUNTIME_DIR: '/runtime',
            LANG: 'C.UTF-8',
          },
        },
      );
      const stop = () => sandbox.kill('SIGKILL');
      controller.signal.addEventListener('abort', stop);
      let output = '';
      sandbox.stdout.on('data', (chunk) => {
        output += chunk;
      });
      const [code, signal] = await once(sandbox, 'close');
      controller.signal.removeEventListener('abort', stop);
      if (code !== 0)
        throw new Error(`${mode} ${cache} failed (${signal ?? code})`);
      return JSON.parse(output);
    });
    console.log(
      JSON.stringify(
        { version, node: process.version, idleMs, samples },
        null,
        2,
      ),
    );
  } finally {
    for (const signal of signals) process.off(signal, abort);
    fs.rmSync(base, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await run();
