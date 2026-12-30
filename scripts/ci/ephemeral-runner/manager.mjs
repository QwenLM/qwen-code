import { hash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync, realpathSync, renameSync } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  statfs,
  writeFile,
} from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const DOCKER_CONTAINER_ID = /^[0-9a-f]{64}$/;
const FLEET_POOL_PATTERN = 'fleet-[0-9a-f]{32}';
const INSTANCE_ID_PATTERN = '[0-9a-f-]{36}';
const FLEET_POOL_ID = new RegExp(`^${FLEET_POOL_PATTERN}$`);
const INSTANCE_ID = new RegExp(`^${INSTANCE_ID_PATTERN}$`);
const FLEET_LOG = new RegExp(
  `^qwen-(${FLEET_POOL_PATTERN})-\\d+-(?:orphan|${INSTANCE_ID_PATTERN})-`,
);
const MAX_SLOTS = 64;
const releasedLockTokens = new Set();

const sleep = (ms) =>
  new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

function quotaRefused(error) {
  // Image pulls can fail during create. A repository path containing
  // "storage-opt" is not a diagnostic about the daemon's quota support.
  const message = (error.stderr || error.message || '')
    .trim()
    .replace(/^(?:docker:\s*)?(?:Error response from daemon:\s*)?/i, '');
  return (
    /\bunsupported size\b/i.test(message) ||
    /(?:^|[\s'"])--storage-opt\b/i.test(message) ||
    /\b(?:unsupported|invalid)\s+(?:storage[- ]?opt(?:ion)?s?|pquota|prjquota)\b/i.test(
      message,
    ) ||
    /\b(?:pquota|prjquota)\s+(?:mount option|is not|not supported|required)\b/i.test(
      message,
    ) ||
    /\bproject quotas?\s+(?:are|is)\s+not\s+(?:enabled|supported|available)\b/i.test(
      message,
    ) ||
    /\bfailed to set project quota\b/i.test(message)
  );
}

// GitHub's primary window resets hourly; ignore implausible future deadlines.
const MAX_RATE_LIMIT_WAIT_MS = 2 * 60 * 60 * 1000;
const MAX_RUNNER_PAGES = 1000;
const REPO_PATTERN = /^(?!\.{1,2}\/)[\w.-]{1,100}\/(?!\.{1,2}$)[\w.-]{1,100}$/;

function githubResponse(output) {
  const head = /^HTTP\/[\d.]+ (\d{3})[^\n]*\n((?:[^\r\n]+\r?\n)*)\r?\n/.exec(
    output,
  );
  if (!head) return { body: output };
  const headers = new Map(
    head[2].split(/\r?\n/).map((line) => {
      const colon = line.indexOf(':');
      return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()];
    }),
  );
  const number = (key) => {
    const value = headers.get(key);
    if (/^\d{1,12}$/.test(value)) return Number(value);
  };
  let retry = number('retry-after');
  if (retry === undefined) {
    const date = Date.parse(headers.get('retry-after') ?? '');
    if (Number.isFinite(date))
      retry = Math.max(0, Math.ceil((date - Date.now()) / 1000));
  }
  return {
    status: Number(head[1]),
    remaining: number('x-ratelimit-remaining'),
    reset: number('x-ratelimit-reset'),
    retry,
    next: /rel="next"/.test(headers.get('link')),
    body: output.slice(head[0].length),
  };
}

export function command(
  program,
  args,
  { env = process.env, input, timeout = 30000, binary = false, signal } = {},
) {
  return new Promise((resolveCommand, reject) => {
    const child = spawn(program, args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      signal,
    });
    const output = [];
    let outputSize = 0;
    let stderr = '';
    const timer =
      timeout > 0
        ? setTimeout(() => child.kill('SIGKILL'), timeout)
        : undefined;
    child.stdout.on('data', (chunk) => {
      outputSize += chunk.length;
      if (outputSize > 4 * 1024 * 1024) child.kill('SIGKILL');
      else output.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.length > 1024 * 1024) child.kill('SIGKILL');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && outputSize <= 4 * 1024 * 1024)
        resolveCommand(
          binary ? Buffer.concat(output) : Buffer.concat(output).toString(),
        );
      else {
        const raw =
          program === 'gh' ? Buffer.concat(output).toString() : undefined;
        const response = raw === undefined ? undefined : githubResponse(raw);
        const status =
          response?.status || Number(stderr.match(/HTTP (\d{3})/)?.[1] || 0);
        const error = new Error(
          `${program} failed (exit ${code}${status ? `, HTTP ${status}` : ''})`,
        );
        error.status = status;
        error.exitCode = code;
        if (response?.status !== undefined) {
          error.remaining = response.remaining;
          error.reset = response.reset;
          error.retry = response.retry;
        }
        if (response) {
          error.runnerBusy =
            status === 422 &&
            /\bis currently running a job\b/i.test(
              `${response.body}\n${stderr}`,
            );
        }
        if (program === 'gh')
          error.limitMessage =
            /(?:api|secondary) rate limit exceeded|exceeded a secondary rate limit|secondary rate limit|abuse detection/i.test(
              `${response?.body ?? raw}\n${stderr}`,
            );
        error.stderr = stderr.slice(0, 8192);
        reject(error);
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

const shutdownInterruptedError = () =>
  Object.assign(new Error('Manager shutdown deadline elapsed'), {
    shutdownInterrupted: true,
  });

function parseSshDockerHost(value) {
  if (typeof value !== 'string' || !value || /\s/.test(value)) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'ssh:' ||
    url.password ||
    url.pathname ||
    url.search ||
    url.hash ||
    !url.hostname
  )
    return null;
  const hostname = url.hostname;
  const isIpv6 = hostname.startsWith('[') && hostname.endsWith(']');
  if (!isIpv6 && !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(hostname)) return null;
  const username = url.username;
  if (username && !/^[a-zA-Z0-9._][a-zA-Z0-9._-]*$/.test(username)) return null;
  if (url.port) {
    const portNumber = Number(url.port);
    if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535)
      return null;
  }
  const bareHost = isIpv6 ? hostname.slice(1, -1) : hostname;
  return {
    uri: value,
    target: username ? `${username}@${bareHost}` : bareHost,
    port: url.port || undefined,
  };
}

function validate(c) {
  if (
    typeof c.repo !== 'string' ||
    !REPO_PATTERN.test(c.repo) ||
    typeof c.poolId !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,39}$/.test(c.poolId || '') ||
    !/^(?:[a-zA-Z0-9][a-zA-Z0-9._:/-]*@)?sha256:[a-f0-9]{64}$/.test(
      c.image || '',
    ) ||
    !Number.isInteger(c.slots) ||
    c.slots < 1 ||
    c.slots > MAX_SLOTS ||
    !Number.isInteger(c.runnerGroupId) ||
    c.runnerGroupId < 1 ||
    !Array.isArray(c.labels) ||
    !c.labels.length ||
    c.labels.length > 100 ||
    !c.labels.every(
      (label) =>
        typeof label === 'string' && /^[a-zA-Z0-9_-]{1,63}$/.test(label),
    ) ||
    typeof c.stateDir !== 'string' ||
    !isAbsolute(c.stateDir) ||
    typeof c.logDir !== 'string' ||
    !isAbsolute(c.logDir) ||
    (c.dockerSocket !== undefined && c.dockerHost !== undefined) ||
    (c.dockerSocket !== undefined &&
      (typeof c.dockerSocket !== 'string' ||
        !isAbsolute(c.dockerSocket) ||
        c.dockerSocket.includes('\n'))) ||
    (c.dockerHost !== undefined && !parseSshDockerHost(c.dockerHost)) ||
    !Number.isFinite(c.cpus) ||
    !(c.cpus > 0) ||
    !/^[1-9]\d*[mMgG]$/.test(c.memory || '') ||
    !Number.isInteger(c.pidsLimit) ||
    c.pidsLimit < 1 ||
    !Number.isFinite(c.ttlSeconds) ||
    !(c.ttlSeconds > 0) ||
    !Number.isFinite(c.shutdownGraceSeconds) ||
    !(c.shutdownGraceSeconds >= 0) ||
    (c.drainTimeoutSeconds !== undefined &&
      (!Number.isFinite(c.drainTimeoutSeconds) || c.drainTimeoutSeconds < 0)) ||
    !Number.isSafeInteger(c.minDiskBytes) ||
    c.minDiskBytes < 0 ||
    (c.stallAlertSeconds !== undefined &&
      (!Number.isFinite(c.stallAlertSeconds) || c.stallAlertSeconds < 1))
  )
    throw new Error('Invalid manager configuration');
  const positive = (n) => Number.isSafeInteger(n) && n > 0;
  if (
    (c.minFreeInodes !== undefined &&
      (!positive(c.minFreeInodes) || c.dockerHost)) ||
    (c.storage !== undefined &&
      (c.dockerHost ||
        !['soft', 'hard'].includes(c.storage?.mode) ||
        !positive(c.storage.bytes) ||
        (c.storage.inodes !== undefined && !positive(c.storage.inodes)) ||
        Object.keys(c.storage).some(
          (key) => !['mode', 'bytes', 'inodes'].includes(key),
        )))
  )
    throw new Error('Invalid local storage policy');
  if (c.proxy !== undefined) {
    if (
      typeof c.proxy !== 'object' ||
      c.proxy === null ||
      Array.isArray(c.proxy)
    )
      throw new Error('Invalid proxy configuration');
    const { http, https, noProxy } = c.proxy;
    // The proxy env reaches untrusted fork jobs, so a URL with embedded
    // credentials would leak them; reject userinfo outright.
    const validProxyUrl = (value) => {
      if (typeof value !== 'string' || !value) return false;
      try {
        const url = new URL(value);
        return !url.username && !url.password;
      } catch {
        return false;
      }
    };
    if (http !== undefined && !validProxyUrl(http))
      throw new Error('Invalid proxy.http');
    if (https !== undefined && !validProxyUrl(https))
      throw new Error('Invalid proxy.https');
    if (noProxy !== undefined && (typeof noProxy !== 'string' || !noProxy))
      throw new Error('Invalid proxy.noProxy');
  }
}

export function backoffDelay(failures, isRateLimited) {
  const base = isRateLimited ? 30000 : 10000;
  const max = isRateLimited ? 300000 : 60000;
  const delay = Math.min(base * 2 ** Math.min(failures - 1, 5), max);
  // Equal jitter: without it every slot that entered the storm together
  // wakes together and keeps hammering the API at the same instant.
  return Math.round(delay / 2 + Math.random() * (delay / 2));
}

export function createManager(config, dependencies = {}) {
  validate(config);
  if ((config.storage || config.minFreeInodes) && !dependencies.storage)
    throw new Error('Storage policies require an updated fleet.mjs');
  // GitHub's offline runner sweep sees a repository, not Gateway tenants.
  // Scope both registration names and Docker labels to this pairing.
  if (dependencies.fleetNodeId) {
    const key = JSON.stringify([
      dependencies.fleetNodeId,
      config.repo.toLowerCase(),
      config.poolId.toLowerCase(),
    ]);
    config = { ...config, poolId: `fleet-${hash('sha256', key).slice(0, 32)}` };
  }
  const runnerName = (slot) =>
    `ecs-qwen-${config.poolId}-${String(slot).padStart(2, '0')}`;
  // The GitHub registration name must be unique per registration. Reusing the
  // bare display name would collide with any leftover registration that still
  // owns it, and GitHub rejects a duplicate name with HTTP 422 while the
  // leftover is busy, wedging the slot. A short suffix keeps every
  // registration distinct; the `ecs-qwen-` prefix still carries the pool caps.
  const uniqueRunnerName = (slot) =>
    `${runnerName(slot)}-${randomUUID().slice(0, 8)}`;
  const execute = dependencies.command || command;
  const removeEntry = dependencies.rm ?? rm;
  const remoteSsh = config.dockerHost
    ? parseSshDockerHost(config.dockerHost)
    : null;
  const run = (program, args, options = {}) => {
    if (program === 'ssh') {
      const source = options.env || process.env;
      const env = {};
      for (const key of ['PATH', 'HOME', 'SSH_AUTH_SOCK', 'XDG_RUNTIME_DIR']) {
        if (source[key] !== undefined) env[key] = source[key];
      }
      return execute(program, args, { ...options, env });
    }
    if (program !== 'docker') return execute(program, args, options);
    const source = options.env || process.env;
    const env = {};
    const allowlist = remoteSsh
      ? ['PATH', 'HOME', 'DOCKER_CONFIG', 'XDG_RUNTIME_DIR', 'SSH_AUTH_SOCK']
      : ['PATH', 'HOME', 'DOCKER_CONFIG', 'XDG_RUNTIME_DIR'];
    for (const key of allowlist) {
      if (source[key] !== undefined) env[key] = source[key];
    }
    env.DOCKER_HOST = remoteSsh
      ? remoteSsh.uri
      : `unix://${config.dockerSocket || '/var/run/docker.sock'}`;
    if (args[0] === 'create' && options.env?.RUNNER_JIT_CONFIG)
      env.RUNNER_JIT_CONFIG = options.env.RUNNER_JIT_CONFIG;
    if (args[0] === 'create' && config.proxy) {
      if (config.proxy.http) env.HTTP_PROXY = config.proxy.http;
      if (config.proxy.https) env.HTTPS_PROXY = config.proxy.https;
      if (config.proxy.noProxy) env.NO_PROXY = config.proxy.noProxy;
    }
    return execute(program, args, { ...options, env });
  };
  const wait = dependencies.sleep || sleep;
  const startLayerTimer =
    dependencies.layerTimer ??
    ((callback) => {
      const timer = setInterval(callback, 1000);
      timer.unref?.();
      return () => clearInterval(timer);
    });
  const remoteDiskStats = async (remotePath) => {
    const escaped = `'${remotePath.replace(/'/g, "'\\''")}'`;
    let output;
    try {
      output = await run('ssh', [
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=10',
        ...(remoteSsh.port ? ['-p', remoteSsh.port] : []),
        '--',
        remoteSsh.target,
        `df -Pk -- ${escaped}`,
      ]);
    } catch (error) {
      // A bare "ssh failed (exit 255)" hides whether it was an unknown host
      // key, a wrong user, or an unreachable host. Keep the message stable per
      // failure mode (no timestamps/attempts) so the stall detector still
      // groups identical failures.
      throw new Error(
        `ssh disk check failed for ${remoteSsh.target}: ${error.message}${
          error.stderr ? ` — ${error.stderr.trim().slice(0, 200)}` : ''
        }`,
      );
    }
    const lines = output
      .trim()
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const dataLine = lines[lines.length - 1] || '';
    const match = dataLine.match(/\s(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s/);
    if (!match)
      throw new Error(
        `Invalid remote disk capacity output from ${remoteSsh.target} for ${remotePath}: ${dataLine.slice(0, 200)}`,
      );
    return { bavail: Number(match[3]), bsize: 1024 };
  };
  const diskStats =
    dependencies.statfs || (remoteSsh ? remoteDiskStats : statfs);
  const remotePollMs = 5000;
  let stopping = false;
  let stopAt = Infinity;
  let cleanupOnlyMode = false;
  let lockToken = null;
  let lostOwnership = false;
  const stateDir = resolve(config.stateDir);
  const logDir = resolve(config.logDir);
  const lockPath = join(stateDir, 'manager.lock');
  // flock holds its advisory lock on a dedicated file, never on the token file
  // itself: flock creates its target as a zero-byte file before any token
  // exists, which a flock-absent manager would read as stale residue.
  const flockPath = join(stateDir, 'manager.lock.flock');
  const slotPath = (slot) => join(stateDir, `slot-${slot}.json`);
  const log = (message) => console.log(`[${config.poolId}] ${message}`);
  // Check again at provisioning and monitoring boundaries: an external change
  // to the lock can happen long after the initial acquisition check.
  const assertStillOwner = async () => {
    if (lockToken === null) return;
    let current = null;
    try {
      current = (await readFile(lockPath, 'utf8')).trim();
    } catch {
      current = null;
    }
    if (lostOwnership || current !== lockToken.trim()) {
      lostOwnership = true;
      stopping = true;
      stopAt = Date.now();
      const error = new Error('Manager lock ownership lost');
      error.ownershipLost = true;
      throw error;
    }
  };
  // Time-based, not retry-count-based: with jittered exponential backoff a
  // retry count no longer maps to a fixed wall-clock delay. Half an hour is
  // long enough that a pool-wide rate-limit storm — every slot backing off on
  // the same 300 s ceiling — does not put one alert per slot in the journal at
  // once, and short enough that a genuinely wedged slot is still surfaced
  // within a shift.
  const stallAlertMs = (config.stallAlertSeconds ?? 1800) * 1000;
  // A backoff sleep must stay interruptible: the service gives the manager
  // TimeoutStopSec to exit, and an unsliced five-minute sleep would have
  // systemd SIGKILL it mid-cycle. Wake at least once a second and cut the
  // sleep short once stop() sets the stopping flag. The flag alone bounds
  // the overshoot to one 1 s slice; a stopAt term here would also make the
  // loop skip every slice when shutdownGraceSeconds is 0.
  const observations = new Map();
  const interruptibleWait = async (slot, ms, pending = false) => {
    if (!pending && Number(slot) <= config.slots)
      observations.set(slot, { kind: 'failed', until: Infinity });
    let remaining = ms;
    try {
      while (!stopping && remaining > 0) {
        const chunk = Math.min(1000, remaining);
        await wait(chunk);
        remaining -= chunk;
      }
    } finally {
      observations.delete(slot);
    }
  };
  // Draining is a shutdown-only cost, so a five-second poll per slot is
  // cheap. Two consecutive idle observations keep a runner that is about to
  // receive a queued job from being killed in the gap between the check and
  // the stop.
  const drainPollMs = 5000;
  const storage = dependencies.storage ?? {};
  const hard = config.storage?.mode === 'hard';
  const layers = new Map();
  const layerScans = new Map();
  const storageNow = dependencies.now ?? (() => performance.now());
  const metric = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : undefined);
  function trip(reason) {
    if (!storage.blocked) {
      storage.blocked = reason;
      log(`STORAGE ALERT: ${reason}; draining, inspect before restart`);
    }
    if (!stopping) stop();
  }

  async function storageReport() {
    let driver,
      filesystem,
      freeBytes,
      freeInodes,
      infoOk = false;
    const name = (value) =>
      typeof value === 'string' && /^[\w.-]{1,32}$/.test(value)
        ? value
        : undefined;
    try {
      const [root, engine, status] = (
        await run(
          'docker',
          [
            'info',
            '--format',
            '{{json .DockerRootDir}}\n{{json .Driver}}\n{{json .DriverStatus}}',
          ],
          { timeout: 2000 },
        )
      )
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      driver = name(engine);
      filesystem = name(
        status?.find(
          (pair) => Array.isArray(pair) && pair[0] === 'Backing Filesystem',
        )?.[1],
      );
      infoOk = true;
      if (isAbsolute(root)) {
        const controller = new AbortController();
        const disk = await Promise.race([
          diskStats(root),
          delay(1000, undefined, { signal: controller.signal }),
        ]).finally(() => controller.abort());
        if (!disk) throw new Error('Docker root check timed out');
        freeBytes = metric(disk.bavail * disk.bsize);
        if (disk.files > 0) freeInodes = metric(disk.ffree);
      }
    } catch {
      // An unreadable Docker root is not the manager state filesystem.
    }
    const unsupported =
      driver === 'overlay2' && ['extfs', 'ext4', 'ext3'].includes(filesystem);
    const candidate = driver === 'overlay2' && filesystem === 'xfs';
    const now = storageNow();
    const samples = [...layers.values()];
    const requireBytes = config.storage?.mode === 'soft';
    const requireInodes = config.storage?.inodes !== undefined;
    if (samples.some((s) => s.until <= now && (requireBytes || requireInodes)))
      trip('sampling');
    const peak = (key) =>
      samples.length &&
      samples.every((s) => s.until > now && s[key] !== undefined)
        ? Math.max(...samples.map((s) => s[key]))
        : undefined;
    const peakBytes = peak('bytes');
    const peakInodes = peak('inodes');
    const reserve =
      freeBytes === undefined ||
      freeBytes < config.minDiskBytes ||
      (config.minFreeInodes !== undefined &&
        (freeInodes === undefined || freeInodes < config.minFreeInodes));
    const knownShortfall =
      (freeBytes !== undefined && freeBytes < config.minDiskBytes) ||
      (config.minFreeInodes !== undefined &&
        freeInodes !== undefined &&
        freeInodes < config.minFreeInodes);
    let risk = 'none';
    if (storage.blocked) risk = storage.blocked;
    else if (knownShortfall) risk = 'reserve';
    else if (hard && !candidate && !infoOk) risk = 'quota';
    else if (reserve) risk = 'reserve';
    else if (hard && !candidate) risk = 'quota';
    else if (
      samples.length &&
      (peakBytes === undefined || peakInodes === undefined)
    )
      risk = 'unknown';
    return {
      mode: 'observe',
      ...config.storage,
      driver,
      filesystem,
      freeBytes,
      freeInodes,
      peakBytes,
      peakInodes,
      risk,
      quota: unsupported
        ? 'unsupported'
        : hard && candidate && samples.length && storage.blocked !== 'quota'
          ? 'configured'
          : 'unknown',
    };
  }

  async function observeLayer(slot, id, signal) {
    const started = storageNow();
    const sample = { until: started + 15000 };
    const previous = layers.get(slot);
    if (!previous) layers.set(slot, sample);
    else if (previous.until > started) previous.until = sample.until;
    else if (
      config.storage?.mode === 'soft' ||
      config.storage?.inodes !== undefined
    )
      trip('sampling');
    try {
      const [size, upper] = (
        await run(
          'docker',
          [
            'inspect',
            '--size',
            '--format',
            '{{json .SizeRw}}\n{{with .GraphDriver}}{{json .Data.UpperDir}}{{else}}null{{end}}',
            id,
          ],
          { timeout: 3000, signal },
        )
      )
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      if (signal.aborted) return;
      sample.bytes = metric(size);
      if (sample.bytes >= config.storage?.bytes) trip('budget');
      if (typeof upper !== 'string' || !isAbsolute(upper)) return;
      let attempts = config.storage?.inodes ? 2 : 1;
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (attempt) await delay(250 * attempt, undefined, { signal });
        const output = await run('du', ['--inodes', '-sx', '--', upper], {
          timeout: 3000,
          signal,
          env: { PATH: process.env.PATH },
        }).catch((error) => {
          // A disappearing child merits one more scan, never a partial count.
          if (
            attempt === 1 &&
            error.exitCode === 1 &&
            error.stderr?.includes(`${upper}/`) &&
            error.stderr.includes('No such file or directory')
          )
            attempts = 3;
          return '';
        });
        if (signal.aborted) return;
        sample.inodes = metric(Number(output.match(/^(\d+)\s/)?.[1]));
        if (sample.inodes !== undefined) break;
      }
      if (sample.inodes >= config.storage?.inodes) trip('budget');
    } catch {
      // Never substitute shared filesystem counters for a missing layer sample.
    } finally {
      if (!signal.aborted) {
        layers.set(slot, sample);
        if (
          (config.storage?.mode === 'soft' && sample.bytes === undefined) ||
          (config.storage?.inodes && sample.inodes === undefined)
        )
          trip('sampling');
      }
    }
  }
  function slotUsage() {
    const counts = {
      busyRunners: [],
      busy: 0,
      idle: 0,
      failed: 0,
      unknown: config.slots,
      draining: stopping ? config.slots : 0,
    };
    if (!lostOwnership) {
      const now = storageNow();
      for (const [slot, sample] of observations) {
        if (!(Number(slot) >= 1 && Number(slot) <= config.slots)) continue;
        const validMs = Math.floor(sample.until - now);
        if (!sample.kind || validMs <= 0) continue;
        if (sample.kind === 'busy')
          counts.busyRunners.push({ slot, runnerId: sample.runnerId, validMs });
        counts[sample.kind]++;
        counts.unknown--;
      }
    }
    if (
      config.observeJobs === true &&
      counts.busy &&
      !stopping &&
      (!process.env.GH_HOST || process.env.GH_HOST === 'github.com') &&
      REPO_PATTERN.test(config.repo)
    ) {
      attachJobs(counts.busyRunners);
    }
    return counts;
  }
  async function observeSlot(slot, id, runnerId, signal) {
    const sample = { runnerId, until: storageNow() + 12_000 };
    try {
      const names = (
        await run('docker', ['top', id, '-eo', 'pid,comm'], {
          timeout: 2000,
          signal,
        })
      )
        .split('\n')
        .map((line) => line.trim().match(/^\d+\s+(\S+)$/)?.[1]);
      if (names.includes('Runner.Worker')) sample.kind = 'busy';
      else if (names.includes('Runner.Listener')) sample.kind = 'idle';
    } catch {
      // Process visibility is advisory and must never delay shutdown or renewal.
    }
    if (!signal.aborted) observations.set(slot, sample);
  }
  const containerHasWorker = async (id) => {
    try {
      return /\bRunner\.Worker\b/.test(await run('docker', ['top', id]));
    } catch {
      // An unreadable process table is not proof of an idle runner. Keep
      // waiting and let the drain deadline decide.
      return true;
    }
  };
  function parseJson(text) {
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('Invalid JSON response from GitHub');
    }
  }

  const quota = dependencies.quota ?? {};
  const reserve = 2 * config.slots;
  let listing;
  // In-process fallback when a filesystem error prevents persisting that a
  // preflight intent was rejected or never sent; keeps retries from being
  // misread as an ambiguous lost JIT response.
  const knownRejected = dependencies.knownRejected ?? new Map();
  const knownRateLimited = dependencies.knownRateLimited ?? new Map();

  function expireWindow(now) {
    if (quota.resetAt !== undefined && quota.resetAt <= now) {
      quota.left = undefined;
      quota.resetAt = undefined;
      quota.resetSynthetic = false;
      quota.headerResetAt = undefined;
      quota.generation = (quota.generation ?? 0) + 1;
    }
  }

  function observe(
    response,
    requestGeneration = quota.generation ?? 0,
    requestStartedAt = Date.now(),
  ) {
    const { status, remaining, reset, retry, limitMessage } = response;
    const now = Date.now();
    expireWindow(now);
    if (requestGeneration !== (quota.generation ?? 0)) return;
    const priorResetSynthetic = quota.resetSynthetic === true;
    const retryHonored = status >= 300 && retry !== undefined && retry > 0;
    const limited =
      status === 429 ||
      limitMessage ||
      retryHonored ||
      (status === 403 && (remaining === 0 || retry !== undefined));
    const exhausted = remaining === 0;
    const rawResetAt = reset * 1000;
    const resetAt =
      rawResetAt > now && rawResetAt - now <= MAX_RATE_LIMIT_WAIT_MS
        ? rawResetAt
        : 0;
    // A response whose reset already passed belongs to the previous window
    // only if the request was sent before that reset; newer requests stay
    // authoritative even with a stale reset header.
    if (
      reset !== undefined &&
      rawResetAt > 0 &&
      rawResetAt <= now &&
      requestStartedAt < rawResetAt
    )
      return;
    const replacesReset =
      resetAt > 0 &&
      (quota.resetAt === undefined ||
        quota.resetSynthetic === true ||
        resetAt > quota.resetAt);
    const staleReset =
      reset !== undefined &&
      rawResetAt > 0 &&
      quota.resetAt !== undefined &&
      !replacesReset &&
      rawResetAt < quota.resetAt;
    const knownResetAt = replacesReset
      ? resetAt
      : quota.resetSynthetic === true
        ? 0
        : quota.resetAt || resetAt;
    const retryDelayMs =
      retryHonored && retry * 1000 <= MAX_RATE_LIMIT_WAIT_MS ? retry * 1000 : 0;
    const priorUntilSynthetic =
      quota.untilSynthetic ??
      (quota.resetSynthetic === true &&
        quota.until !== undefined &&
        quota.until <= quota.resetAt);
    const priorExplicitUntil =
      quota.untilExplicit ?? (priorUntilSynthetic ? 0 : (quota.until ?? 0));
    const handledExplicit = limited || exhausted;
    if (handledExplicit) {
      const explicitDeadline = Math.max(
        exhausted && (!staleReset || retryDelayMs === 0) ? knownResetAt : 0,
        retryDelayMs ? now + retryDelayMs : 0,
      );
      quota.failures = (quota.failures ?? 0) + 1;
      if (explicitDeadline > 0) {
        const explicitFloor = Math.max(priorExplicitUntil, explicitDeadline);
        quota.untilExplicit = explicitFloor;
        quota.until = explicitFloor;
        quota.untilSynthetic = false;
      } else {
        if (priorExplicitUntil > 0) quota.untilExplicit = priorExplicitUntil;
        const fallback = now + backoffDelay(quota.failures, true);
        const oldUntil = quota.until ?? 0;
        if (!priorUntilSynthetic && oldUntil >= fallback) {
          quota.until = oldUntil;
        } else {
          quota.until = Math.max(oldUntil, fallback);
          quota.untilSynthetic = true;
        }
      }
      response.retryAt = quota.until;
    } else if (status >= 200 && status < 300) quota.failures = 0;
    if (
      !handledExplicit &&
      replacesReset &&
      priorUntilSynthetic &&
      resetAt < (quota.until ?? Infinity)
    ) {
      quota.until = Math.max(resetAt, priorExplicitUntil);
      quota.untilExplicit = quota.until;
      quota.untilSynthetic = false;
    }
    if (replacesReset) {
      quota.left =
        remaining !== undefined
          ? remaining
          : quota.resetSynthetic === true
            ? undefined
            : quota.left;
      quota.resetAt = resetAt;
      quota.resetSynthetic = false;
      quota.headerResetAt = resetAt;
    } else if (
      !staleReset &&
      remaining !== undefined &&
      (remaining === 0 || resetAt || (remaining > 0 && remaining <= reserve))
    ) {
      // Concurrent responses can arrive out of order. Never refund spent calls.
      if (quota.resetAt === undefined) {
        quota.left = remaining;
        quota.resetAt =
          resetAt ||
          (exhausted && quota.untilSynthetic === false
            ? quota.until
            : now + 30000);
        quota.resetSynthetic = !resetAt;
        if (!resetAt) quota.headerResetAt = undefined;
      } else {
        quota.left = Math.min(quota.left ?? Infinity, remaining);
        if (resetAt) quota.headerResetAt = resetAt;
      }
    }
    if (exhausted && staleReset && retryDelayMs === 0)
      quota.left = Math.min(quota.left ?? Infinity, 0);
    if (
      handledExplicit &&
      quota.resetSynthetic === true &&
      priorResetSynthetic &&
      quota.until !== undefined &&
      quota.until > now &&
      quota.resetAt !== undefined
    )
      quota.resetAt = quota.until;
    if (limited || remaining <= reserve)
      log(
        `GitHub budget HTTP ${status}: remaining=${remaining ?? 'unknown'} reset=${reset ?? 'unknown'} retry-after=${retry ?? 'unknown'}`,
      );
  }

  async function api(args, input, optional = false, signal) {
    const now = Date.now();
    expireWindow(now);
    const retryAt = Math.max(
      quota.until ?? 0,
      quota.left <= (optional ? reserve : 0) ? quota.resetAt : 0,
    );
    if (retryAt > now)
      throw Object.assign(new Error('GitHub budget paused'), { retryAt });
    if (quota.left !== undefined) quota.left--;
    const requestGeneration = quota.generation ?? 0;
    const requestStartedAt = Date.now();
    const mutation = args.includes('-X');
    if (mutation) listing = undefined;
    try {
      let response;
      try {
        const output = await run(
          'gh',
          ['api', '--include', ...args, ...(input ? ['--input', '-'] : [])],
          {
            env: process.env,
            input: input && JSON.stringify(input),
            ...(signal && { signal, timeout: 4000 }),
          },
        );
        response = githubResponse(output);
        if (
          response.status !== undefined &&
          (response.status < 200 || response.status >= 300) &&
          /(?:api|secondary) rate limit exceeded|exceeded a secondary rate limit|secondary rate limit|abuse detection/i.test(
            response.body ?? '',
          )
        )
          response.limitMessage = true;
        observe(response, requestGeneration, requestStartedAt);
      } catch (error) {
        observe(error, requestGeneration, requestStartedAt);
        throw error;
      }
      if (
        response.status !== undefined &&
        (response.status < 200 || response.status >= 300)
      ) {
        const error = new Error(`gh failed (exit 0, HTTP ${response.status})`);
        error.status = response.status;
        if (response.retryAt !== undefined) error.retryAt = response.retryAt;
        if (response.remaining !== undefined)
          error.remaining = response.remaining;
        if (response.reset !== undefined) error.reset = response.reset;
        if (response.retry !== undefined) error.retry = response.retry;
        if (response.limitMessage) error.limitMessage = true;
        throw error;
      }
      return response;
    } finally {
      if (mutation) listing = undefined;
    }
  }

  async function gh(args, input) {
    return (await api(args, input, !args.includes('DELETE'))).body;
  }

  const jobs = new Map();
  let jobsExpireAt = -Infinity;
  let jobScan;
  let jobExpiry;

  function attachJobs(runners) {
    const now = storageNow();
    const wallNow = Date.now();
    if (now < jobsExpireAt) {
      for (const runner of runners) {
        const match = jobs.get(runner.runnerId);
        if (!match) continue;
        const { started, ...job } = match;
        runner.job = {
          ...job,
          validMs: Math.floor(jobsExpireAt - now),
          ...(started >= 0 &&
            started <= wallNow && { elapsedMs: wallNow - started }),
        };
      }
      return;
    }
    jobs.clear();
    if (jobScan || now < quota.nextJobScan) return;
    jobsExpireAt = quota.nextJobScan = now + 30_000;
    clearTimeout(jobExpiry);
    jobExpiry = setTimeout(() => jobs.clear(), 30_000).unref();
    jobScan = new AbortController();
    const signal = AbortSignal.any([
      jobScan.signal,
      AbortSignal.timeout(10_000),
    ]);
    void scanJobs(new Set(runners.map((r) => r.runnerId)), signal)
      .catch((error) => {
        if ([401, 403, 404].includes(error.status))
          quota.nextJobScan = storageNow() + 300_000;
      })
      .finally(() => {
        jobScan = undefined;
      });
  }

  async function scanJobs(ids, signal) {
    const positive = (value) => Number.isSafeInteger(value) && value > 0;
    const text = (value) =>
      typeof value === 'string' &&
      value.length <= 160 &&
      value.trim() &&
      !/[\p{Cc}\p{Bidi_Control}]/u.test(value);
    async function list(path, key, limit) {
      signal.throwIfAborted();
      expireWindow(Date.now());
      if (
        stopping ||
        lostOwnership ||
        storageNow() >= jobsExpireAt ||
        quota.left <= reserve + 1
      )
        return;
      const response = await api(
        [
          '--hostname',
          'github.com',
          `/repos/${config.repo}/actions/runs${path}per_page=${limit}`,
        ],
        undefined,
        true,
        signal,
      );
      if (response.status !== 200 || response.next) {
        if ([401, 403, 404].includes(response.status))
          throw Object.assign(new Error('GitHub job metadata unavailable'), {
            status: response.status,
          });
        return;
      }
      const data = parseJson(response.body);
      const rows = data[key];
      if (
        Array.isArray(rows) &&
        rows.length === data.total_count &&
        rows.length <= limit
      )
        return rows;
    }
    const runs = await list('?status=in_progress&', 'workflow_runs', 5);
    if (!runs) return;
    const matches = new Map();
    for (const run of runs) {
      if (
        run.repository?.full_name?.toLowerCase() !==
          config.repo.toLowerCase() ||
        run.status !== 'in_progress' ||
        !positive(run.id) ||
        !positive(run.run_attempt)
      )
        return;
      const rows = await list(
        `/${run.id}/attempts/${run.run_attempt}/jobs?`,
        'jobs',
        100,
      );
      if (!rows) return;
      for (const job of rows) {
        if (job.run_id !== run.id || job.run_attempt !== run.run_attempt)
          return;
        if (job.status !== 'in_progress' || !ids.has(job.runner_id)) continue;
        const pr =
          run.pull_requests?.length === 1
            ? run.pull_requests[0]?.number
            : undefined;
        if (
          matches.has(job.runner_id) ||
          !positive(job.id) ||
          !text(job.name) ||
          job.completed_at != null
        ) {
          matches.set(job.runner_id, null);
          continue;
        }
        matches.set(job.runner_id, {
          id: job.id,
          runId: run.id,
          name: job.name,
          started:
            typeof job.started_at === 'string'
              ? Date.parse(job.started_at)
              : NaN,
          ...(positive(pr) && { pr }),
          ...(text(run.head_branch) && { branch: run.head_branch }),
        });
      }
    }
    if (
      !signal.aborted &&
      !stopping &&
      !lostOwnership &&
      storageNow() < jobsExpireAt
    ) {
      for (const [id, match] of matches) if (match) jobs.set(id, match);
      if (jobs.size) dependencies.onJobsReady?.();
    }
  }

  async function writeState(path, state) {
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
      await (dependencies.rename ?? rename)(temp, path);
    } catch (error) {
      try {
        await rm(temp, { force: true });
      } catch {
        // Preserve the original write error.
      }
      throw error;
    }
  }
  const save = (slot, state) => writeState(slotPath(slot), state);
  const linkSlot = dependencies.linkSlot ?? link;
  const restoreQuarantinedSlot = async (backup, path) => {
    try {
      await link(backup, path);
    } catch (error) {
      if (error.code !== 'EEXIST' && error.code !== 'ENOENT') throw error;
    }
    await rm(backup, { force: true }).catch(() => {});
  };
  const saveSlotIfAbsent = async (slot, state) => {
    const path = slotPath(slot);
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
      try {
        await linkSlot(temp, path);
        return true;
      } catch (error) {
        if (error.code === 'EEXIST') return false;
        throw error;
      }
    } finally {
      await rm(temp, { force: true }).catch(() => {});
    }
  };
  const writeSlotTemp = dependencies.writeSlotTemp ?? writeFile;
  const saveSlotOwned = async (slot, state) => {
    const path = slotPath(slot);
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeSlotTemp(temp, JSON.stringify(state), { mode: 0o600 });
      if (lockToken !== null) {
        let currentLock = null;
        try {
          currentLock = readFileSync(lockPath, 'utf8').trim();
        } catch {
          // A missing or unreadable lock is treated as lost ownership.
        }
        if (lostOwnership || currentLock !== lockToken.trim()) {
          lostOwnership = true;
          stopping = true;
          stopAt = Date.now();
          throw Object.assign(new Error('Manager lock ownership lost'), {
            ownershipLost: true,
          });
        }
      }
      let current;
      try {
        current = JSON.parse(readFileSync(path, 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') throw slotReplacedError();
        throw error;
      }
      if (current?.name !== state.name) throw slotReplacedError();
      renameSync(temp, path);
    } finally {
      await rm(temp, { force: true }).catch(() => {});
    }
  };

  const outstanding = new Map();
  function cleanupStatus() {
    if (!outstanding.size) return {};
    const cleanupIssue = [...outstanding.values()].find(Boolean);
    return {
      pendingCleanup: outstanding.size,
      ...(cleanupIssue && { cleanupIssue }),
    };
  }

  const scope = (slot) => ({ repo: config.repo, poolId: config.poolId, slot });
  async function load(slot) {
    try {
      const raw = await readFile(slotPath(slot), 'utf8');
      let state;
      try {
        state = JSON.parse(raw);
      } catch {
        throw new Error('Invalid slot state; manual reconciliation required');
      }
      // Reconcile identities created before the ECS-compatible name prefix.
      const name =
        typeof state?.name === 'string' ? state.name.replace(/^ecs-/, '') : '';
      const prefix = `qwen-${config.poolId}-${slot}-`;
      // Main wrote the bare display name before registrations gained a
      // unique suffix; accept that legacy shape so a deploy over a running
      // host loads (and then cleans up) its existing slots. The next start()
      // writes the suffixed name.
      //
      // The registration name is checked in three places: here, the
      // identity-less sweep's `owned` filter, and the label-recovery matcher
      // below. They must agree — a registration one of them accepts and
      // another rejects is either leaked or deleted by guesswork — so change
      // all three together (or lift them into one predicate) rather than one.
      const validRunnerName = (value) =>
        value === runnerName(slot) ||
        (value.startsWith(`${runnerName(slot)}-`) &&
          /^[0-9a-f]{8}$/.test(value.slice(runnerName(slot).length + 1)));
      const busy = state?.deferred;
      const now = Date.now();
      const clockSkew = 7 * 24 * 60 * 60 * 1000;
      const validDeferred =
        busy === undefined ||
        (typeof busy === 'object' &&
          busy !== null &&
          !Array.isArray(busy) &&
          !state.uncertain &&
          Number.isSafeInteger(busy.since) &&
          busy.since >= 0 &&
          busy.since <= now + clockSkew &&
          Number.isSafeInteger(busy.attempts) &&
          busy.attempts >= 1 &&
          busy.attempts <= 4 &&
          Number.isSafeInteger(busy.retryAt) &&
          busy.retryAt > busy.since &&
          (busy.updatedAt === undefined
            ? busy.retryAt <= now + clockSkew + 60000
            : Number.isSafeInteger(busy.updatedAt) &&
              busy.updatedAt >= busy.since &&
              busy.updatedAt < busy.retryAt &&
              busy.retryAt - busy.updatedAt <= 60000 &&
              busy.updatedAt <= now + clockSkew));
      const scoped =
        state?.repo !== undefined ||
        state?.poolId !== undefined ||
        state?.slot !== undefined ||
        busy !== undefined;
      if (
        (scoped &&
          (typeof state.repo !== 'string' ||
            state.repo.toLowerCase() !== config.repo.toLowerCase() ||
            state.poolId !== config.poolId ||
            state.slot !== slot ||
            typeof state.runnerName !== 'string')) ||
        !validDeferred ||
        !name.startsWith(prefix) ||
        !INSTANCE_ID.test(name.slice(prefix.length)) ||
        (state.runnerName !== undefined &&
          (typeof state.runnerName !== 'string' ||
            !validRunnerName(state.runnerName))) ||
        (state.rejected !== undefined &&
          (state.rejected !== true || !state.uncertain)) ||
        typeof state.uncertain !== 'boolean' ||
        (!state.uncertain &&
          (!Number.isSafeInteger(state.runnerId) || state.runnerId < 1)) ||
        (state.runnerId !== undefined &&
          (!Number.isSafeInteger(state.runnerId) || state.runnerId < 1))
      )
        throw new Error('Invalid slot state; manual reconciliation required');
      if (state.uncertain && !state.rejected) {
        if (knownRejected.get(slot) === state.name) {
          state.rejected = true;
          if (knownRateLimited.get(slot) === state.name)
            state.rateLimited = true;
        } else {
          try {
            const raw = await readFile(
              rejectedMarkerPath(slot, state.name),
              'utf8',
            );
            state.rejected = true;
            knownRejected.set(slot, state.name);
            try {
              const marker = JSON.parse(raw);
              if (marker?.rateLimited === true) {
                state.rateLimited = true;
                knownRateLimited.set(slot, state.name);
              }
            } catch {
              // A malformed marker still counts as an ordinary rejection.
            }
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
        }
      }
      return state;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      outstanding.set(slot, 'identity');
      throw error;
    }
  }

  function rejectedMarkerPath(slot, name) {
    const digest = hash('sha256', name).slice(0, 16);
    return join(stateDir, `slot-${slot}.${digest}.rejected.json`);
  }

  async function slotHasRejectedMarkers(slot) {
    return (await readdir(stateDir).catch(() => [])).some(
      (name) =>
        name.startsWith(`slot-${slot}.`) && name.endsWith('.rejected.json'),
    );
  }

  async function markOwnershipLostRejected(slot, state, deferred) {
    const path = rejectedMarkerPath(slot, state.name);
    let caught;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await writeState(path, {
          name: state.name,
          rejected: true,
          ...(state.rateLimited && { rateLimited: true }),
          ...(state.runnerName && { runnerName: state.runnerName }),
          ...(state.runnerId && { runnerId: state.runnerId }),
          ...(deferred && { deferred }),
        });
        return;
      } catch (error) {
        caught = error;
      }
    }
    knownRejected.set(slot, state.name);
    if (state.rateLimited) knownRateLimited.set(slot, state.name);
    log(
      `slot ${slot}: could not record rejected JIT (${caught?.code ?? 'error'})`,
    );
  }

  async function ownedSlotName(slot) {
    return (await load(slot))?.name;
  }

  function slotReplacedError() {
    return Object.assign(
      new Error(
        'Slot record belongs to another identity; manual reconciliation required',
      ),
      { slotReplaced: true },
    );
  }

  async function discardPreflight(slot, state) {
    let owned;
    try {
      owned = await ownedSlotName(slot);
    } catch (error) {
      knownRejected.set(slot, state.name);
      log(
        `slot ${slot}: could not inspect preflight record (${error.code ?? 'error'}); keeping rejected identity`,
      );
      return;
    }
    if (owned !== state.name) return;
    const path = slotPath(slot);
    const backup = `${path}.${randomUUID()}.discard`;
    let moved = false;
    try {
      await rename(path, backup);
      moved = true;
      let previous;
      try {
        previous = JSON.parse(await readFile(backup, 'utf8'));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        throw slotReplacedError();
      }
      if (previous?.name !== state.name) {
        await restoreQuarantinedSlot(backup, path);
        moved = false;
        return;
      }
      try {
        await removeEntry(backup, { force: true });
        moved = false;
        return;
      } catch (error) {
        log(
          `slot ${slot}: could not discard preflight record (${error.code ?? 'error'}); marking rejected`,
        );
        const current = await ownedSlotName(slot).catch(() => null);
        if (current === undefined) {
          if (await saveSlotIfAbsent(slot, { ...state, rejected: true })) {
            await rm(backup, { force: true }).catch(() => {});
            moved = false;
          } else {
            knownRejected.set(slot, state.name);
          }
        } else if (current !== state.name) {
          return;
        } else {
          try {
            await save(slot, { ...state, rejected: true });
          } catch {
            knownRejected.set(slot, state.name);
            log(`slot ${slot}: could not mark preflight record rejected`);
          }
        }
      }
    } catch (error) {
      if (error?.slotReplaced) {
        await restoreQuarantinedSlot(backup, path);
        moved = false;
        return;
      }
      knownRejected.set(slot, state.name);
      log(
        `slot ${slot}: could not discard preflight record (${error.code ?? 'error'}); keeping rejected identity`,
      );
    } finally {
      if (moved) await rm(backup, { force: true }).catch(() => {});
    }
  }

  async function listContainers(slot) {
    const output = await run('docker', [
      'ps',
      '-aq',
      '--no-trunc',
      '--filter',
      `label=qwen.pool=${config.poolId}`,
      '--filter',
      `label=qwen.slot=${slot}`,
    ]);
    const ids = output.trim().split('\n').filter(Boolean);
    if (remoteSsh && ids.some((id) => !DOCKER_CONTAINER_ID.test(id)))
      throw new Error('Invalid container ID from remote Docker');
    return ids;
  }

  async function listNetworks(slot) {
    const args = [
      'network',
      'ls',
      '-q',
      '--no-trunc',
      '--filter',
      `label=qwen.pool=${config.poolId}`,
    ];
    if (slot !== undefined) args.push('--filter', `label=qwen.slot=${slot}`);
    return (await run('docker', args)).trim().split('\n').filter(Boolean);
  }

  // The labels are the identity anchor label recovery reads back, so
  // provisioning and the refusal-path retry anchor must create identical
  // networks.
  async function createNetwork(slot, name) {
    await assertStillOwner();
    return (
      await run('docker', [
        'network',
        'create',
        '--driver',
        'bridge',
        '--opt',
        'com.docker.network.bridge.enable_icc=false',
        '--label',
        `qwen.pool=${config.poolId}`,
        '--label',
        `qwen.slot=${slot}`,
        '--label',
        `qwen.instance=${name}`,
        name,
      ])
    ).trim();
  }

  async function collectIdentities(containers, networks) {
    const names = [];
    const inspect = async (args, id) =>
      (await run('docker', [...args, id])).trim();
    for (const id of containers)
      names.push(
        await inspect(
          ['inspect', '--format', '{{index .Config.Labels "qwen.instance"}}'],
          id,
        ),
      );
    for (const id of networks)
      names.push(
        await inspect(
          [
            'network',
            'inspect',
            '--format',
            '{{index .Labels "qwen.instance"}}',
          ],
          id,
        ),
      );
    return names;
  }

  // A killed `docker create` CLI can still leave a container behind after the
  // slot state is gone, so the instance label is the surviving identity.
  async function recoverIdentity(slot, names) {
    const prefix = `qwen-${config.poolId}-${slot}-`;
    const identified = [...new Set(names)].filter((name) => {
      const bare = name.replace(/^ecs-/, '');
      return (
        bare.startsWith(prefix) && INSTANCE_ID.test(bare.slice(prefix.length))
      );
    });
    if (identified.length !== 1 || names.some((name) => name !== identified[0]))
      throw new Error(
        identified.length === 0
          ? 'Container has no recorded runner identity; manual reconciliation required'
          : 'Container labels disagree about the runner identity; manual reconciliation required',
      );
    log(`slot ${slot}: recovered runner identity from resource labels`);
    // Resources carry only the instance label, not the registration's display
    // name: main registered under the bare name, this version under a
    // suffixed one. Cleanup matches either, so an orphaned registration is
    // deleted instead of being silently left in the pool.
    return {
      name: identified[0],
      uncertain: false,
    };
  }

  async function scanRunners() {
    const all = [];
    const ids = new Set();
    let expected;
    for (let page = 1; page <= MAX_RUNNER_PAGES; page++) {
      await assertStillOwner();
      if (page > 1 && stopping && Date.now() >= stopAt)
        throw shutdownInterruptedError();
      const { body, next } = await api([
        `/repos/${config.repo}/actions/runners?per_page=100&page=${page}`,
      ]);
      const { runners, total_count: total } = parseJson(body) ?? {};
      if (
        !Array.isArray(runners) ||
        !Number.isSafeInteger(total) ||
        total < 0 ||
        (next && !runners.length)
      )
        throw new Error('Invalid GitHub runner list');
      expected ??= total;
      if (total !== expected) throw new Error('Invalid GitHub runner list');
      for (const runner of runners) {
        if (
          typeof runner?.name !== 'string' ||
          !Number.isSafeInteger(runner.id) ||
          runner.id < 1 ||
          ids.has(runner.id)
        )
          throw new Error('Invalid GitHub runner list');
        ids.add(runner.id);
        all.push({
          id: runner.id,
          name: runner.name,
          status: runner.status,
          busy: runner.busy,
        });
      }
      if (all.length > total) throw new Error('Invalid GitHub runner list');
      if (!next) {
        if (total !== all.length)
          throw new Error('Incomplete GitHub runner list');
        return all;
      }
    }
    throw new Error('Invalid GitHub runner list');
  }

  function listRunners() {
    if (!listing) {
      const pending = scanRunners().finally(() => {
        if (listing === pending) listing = undefined;
      });
      listing = pending;
    }
    return listing;
  }

  let retiredPools = new Set();
  async function pruneLogs() {
    const files = [];
    for (const entry of await readdir(logDir, { withFileTypes: true })) {
      const name = entry.name.replace(/^ecs-/, '');
      const pool = FLEET_LOG.exec(name)?.[1];
      if (
        !entry.isFile() ||
        (!name.startsWith(`qwen-${config.poolId}-`) &&
          !retiredPools.has(pool)) ||
        !/\.(log|tar)$/.test(entry.name)
      )
        continue;
      const path = join(logDir, entry.name);
      const info = await lstat(path);
      files.push({ path, size: info.size, time: info.mtimeMs, pool });
    }
    files.sort((a, b) => b.time - a.time);
    const retained = new Set();
    let size = 0;
    for (const file of files) {
      size += file.size;
      if (file.time < Date.now() - 7 * 86400000 || size > 100 * 1024 * 1024)
        await rm(file.path, { force: true });
      else if (retiredPools.has(file.pool)) retained.add(file.pool);
    }
    return retained;
  }

  async function rollbackOwnedResources(slot, state) {
    if (!state?.name) return;
    const matches = (label) =>
      label === state.name || (label === '' && state.repo === undefined);
    const ownContainers = [];
    for (const id of await listContainers(slot).catch(() => [])) {
      try {
        const label = (
          await run('docker', [
            'inspect',
            '--format',
            '{{index .Config.Labels "qwen.instance"}}',
            id,
          ])
        ).trim();
        if (matches(label)) ownContainers.push(id);
      } catch {
        // An unreadable or vanished resource is not safe to remove here.
      }
    }
    const ownNetworks = [];
    for (const id of await listNetworks(slot).catch(() => [])) {
      try {
        const label = (
          await run('docker', [
            'network',
            'inspect',
            '--format',
            '{{index .Labels "qwen.instance"}}',
            id,
          ])
        ).trim();
        if (matches(label)) ownNetworks.push(id);
      } catch {
        // An unreadable or vanished resource is not safe to remove here.
      }
    }
    for (const id of ownContainers)
      await run('docker', ['rm', '-f', '-v', id]).catch(() => {});
    for (const id of ownNetworks)
      await run('docker', ['network', 'rm', id]).catch(() => {});
    let markerState = state;
    const hasRunnerId =
      Number.isSafeInteger(state.runnerId) && state.runnerId > 0;
    if (hasRunnerId) {
      try {
        await gh([
          '-X',
          'DELETE',
          `/repos/${config.repo}/actions/runners/${state.runnerId}`,
        ]);
      } catch {
        // The identity marker below remains the reconciliation anchor.
      }
    } else if (!state.runnerName) {
      try {
        const successor = await load(slot);
        const prefix = `${runnerName(slot)}-`;
        const candidates = (await listRunners()).filter(
          (runner) =>
            (runner.name === state.name ||
              runner.name === runnerName(slot) ||
              (typeof runner.name === 'string' &&
                runner.name.startsWith(prefix) &&
                /^[0-9a-f]{8}$/.test(runner.name.slice(prefix.length)))) &&
            runner.id !== successor?.runnerId &&
            runner.name !== successor?.runnerName,
        );
        if (candidates.length === 1 && candidates[0].status === 'offline') {
          const [runner] = candidates;
          markerState = {
            ...state,
            runnerName: runner.name,
            runnerId: runner.id,
          };
          try {
            await gh([
              '-X',
              'DELETE',
              `/repos/${config.repo}/actions/runners/${runner.id}`,
            ]);
          } catch {
            // The identity marker below remains the reconciliation anchor.
          }
        }
      } catch {
        // Leave the name-only identity marker as the reconciliation anchor.
      }
    }
    await markOwnershipLostRejected(slot, markerState, state.deferred);
  }

  async function cleanup(
    slot,
    state,
    interruptible = false,
    rollbackReplaced = true,
  ) {
    const progress = { phase: 'local', interruptible };
    try {
      await cleanResources(slot, state, progress);
      outstanding.delete(slot);
    } catch (error) {
      const identityState = state?.name ? state : progress.recoveredState;
      if (rollbackReplaced && error?.slotReplaced && identityState?.name) {
        const current = await ownedSlotName(slot).catch(() => null);
        if (current !== identityState.name)
          await rollbackOwnedResources(slot, identityState);
      }
      if (error.issue === 'timeout') outstanding.set(slot, 'timeout');
      else if (error.retryAt ?? error.cause?.retryAt)
        outstanding.set(slot, undefined);
      else if ([401, 403, 404].includes(error.status))
        outstanding.set(slot, 'access');
      else outstanding.set(slot, progress.phase);
      throw error;
    }
  }

  async function cleanResources(slot, state, progress) {
    const interruptible = progress.interruptible === true;
    const expectedSlotName = state?.name;
    const assertNotInterrupted = async () => {
      await assertStillOwner();
      if (interruptible && stopping) throw shutdownInterruptedError();
    };
    const assertOwnsSlotRecord = async () => {
      const current = await ownedSlotName(slot);
      if (
        current !== expectedSlotName &&
        !(current === undefined && expectedSlotName !== undefined)
      ) {
        log(
          `slot ${slot}: slot record belongs to another identity; preserving successor resources`,
        );
        throw slotReplacedError();
      }
    };
    await assertNotInterrupted();
    await assertOwnsSlotRecord();
    const containers = await listContainers(slot);
    const networks = await listNetworks(slot);
    await assertNotInterrupted();
    let orphanLabels = null;
    if ((containers.length || networks.length) && !state?.name) {
      // An existing network may represent only one of several identities.
      // Retry a failed inspection before removing any of the other labels.
      orphanLabels = await collectIdentities(containers, networks);
      try {
        state = await recoverIdentity(slot, orphanLabels);
        progress.recoveredState = state;
      } catch (error) {
        // No slot state means no cycle of this manager is live for the
        // slot (cycles are serial per slot), so EVERY leftover resource
        // is an orphan — including the multi-identity pile a wedged
        // Docker left behind on hz4 (several `Created` containers per
        // slot after address-pool exhaustion). Refusing to pick one
        // identity there stalled 15/30 slots for 960 identical retries
        // each. Delete the resources without a GitHub identity instead;
        // any registrations they owned are swept by name below. A
        // partially-failed sweep throws and the next cycle retries.
        log(
          `slot ${slot}: ${error.message}; sweeping orphaned resources without a recorded identity`,
        );
        state = null;
      }
    }
    await assertOwnsSlotRecord();
    // A container whose storage layer is gone (dockerd restart left
    // `RWLayer ... is unexpectedly nil`) can never yield logs or a `_diag`
    // archive, and it may vanish from under us mid-cleanup. Detect that
    // from stderr instead of retrying every diagnostic call each cycle.
    const layerless = (error) =>
      /RWLayer of container .* is unexpectedly nil/.test(error?.stderr || '');
    const alreadyGone = (error) =>
      /No such container/i.test(error?.stderr || '');
    // Diagnostics run before any reconciliation refusal so a wedged slot
    // still exports the one container an operator must inspect.
    const captureDiagnostics = async (id) => {
      try {
        const logs = await run('docker', ['logs', '--tail', '10000', id]);
        await writeFile(
          join(
            logDir,
            `${state?.name || `qwen-${config.poolId}-${slot}-orphan`}-${id.slice(0, 12)}.log`,
          ),
          logs.slice(-1024 * 1024),
          { mode: 0o600 },
        );
        await pruneLogs();
      } catch (error) {
        if (layerless(error) || alreadyGone(error)) {
          log(
            `slot ${slot}: container ${id.slice(0, 12)} lost its storage layer or is already gone; skipping diagnostics`,
          );
          return;
        } else log(`slot ${slot}: container logs unavailable`);
      }
      try {
        const archive = await run(
          'docker',
          ['cp', `${id}:/home/node/actions-runner/_diag`, '-'],
          { binary: true },
        );
        await writeFile(
          join(
            logDir,
            `${state?.name || `qwen-${config.poolId}-${slot}-orphan`}-${id.slice(0, 12)}.tar`,
          ),
          archive,
          { mode: 0o600 },
        );
        await pruneLogs();
      } catch (error) {
        if (layerless(error) || alreadyGone(error))
          log(
            `slot ${slot}: container ${id.slice(0, 12)} lost its storage layer or is already gone; skipping diagnostics`,
          );
        else
          log(
            `slot ${slot}: runner diagnostics unavailable or larger than 4 MiB`,
          );
      }
    };
    const removeContainer = async (id) => {
      await assertStillOwner();
      await assertOwnsSlotRecord();
      try {
        await run('docker', ['rm', '-f', '-v', id]);
      } catch (error) {
        if (alreadyGone(error)) return;
        if (layerless(error))
          throw new Error(
            `container ${id.slice(0, 12)} has no storage layer; removal deferred until Docker drops the record`,
            { cause: error },
          );
        throw error;
      }
    };
    if (state?.name && (containers.length || networks.length)) {
      const labels = await collectIdentities(containers, networks);
      if (
        labels.some(
          (name) =>
            name !== state.name && (state?.repo !== undefined || name !== ''),
        )
      ) {
        progress.phase = 'identity';
        throw new Error('Local runner identity mismatch');
      }
    }
    const markerStates = [];
    for (const entry of await readdir(stateDir).catch(() => [])) {
      if (
        !entry.startsWith(`slot-${slot}.`) ||
        !entry.endsWith('.rejected.json')
      )
        continue;
      try {
        const marker = JSON.parse(
          await readFile(join(stateDir, entry), 'utf8'),
        );
        if (typeof marker?.name === 'string' && state?.name !== marker.name) {
          const now = Date.now();
          const markerDeferred = marker.deferred;
          const usableDeferred =
            markerDeferred !== undefined &&
            typeof markerDeferred === 'object' &&
            markerDeferred !== null &&
            !Array.isArray(markerDeferred) &&
            Number.isSafeInteger(markerDeferred.since) &&
            markerDeferred.since >= 0 &&
            markerDeferred.since <= now + 7 * 24 * 60 * 60 * 1000 &&
            Number.isSafeInteger(markerDeferred.attempts) &&
            markerDeferred.attempts >= 1 &&
            markerDeferred.attempts <= 4 &&
            Number.isSafeInteger(markerDeferred.retryAt) &&
            markerDeferred.retryAt > markerDeferred.since &&
            (markerDeferred.updatedAt === undefined
              ? markerDeferred.retryAt <= now + 7 * 24 * 60 * 60 * 1000 + 60000
              : Number.isSafeInteger(markerDeferred.updatedAt) &&
                markerDeferred.updatedAt >= markerDeferred.since &&
                markerDeferred.updatedAt < markerDeferred.retryAt &&
                markerDeferred.retryAt - markerDeferred.updatedAt <= 60000 &&
                markerDeferred.updatedAt <= now + 7 * 24 * 60 * 60 * 1000);
          markerStates.push({
            name: marker.name,
            rejected: true,
            identityMarker: true,
            ...(marker.rateLimited === true && { rateLimited: true }),
            uncertain: false,
            ...(usableDeferred && { deferred: markerDeferred }),
            ...(typeof marker.runnerName === 'string' && {
              runnerName: marker.runnerName,
            }),
            ...(Number.isSafeInteger(marker.runnerId) && {
              runnerId: marker.runnerId,
            }),
            ...(typeof state?.runnerName === 'string' && {
              excludeRunnerName: state.runnerName,
            }),
            ...(Number.isSafeInteger(state?.runnerId) && {
              excludeRunnerId: state.runnerId,
            }),
          });
        }
      } catch {
        // Unreadable or malformed markers are ignored during recovery.
      }
    }
    let orphanSweepBlocked = false;
    if (!state?.name && orphanLabels) {
      // Sweep the registrations BEFORE removing the resources: a rejected
      // DELETE must stay reachable on the next cycle, and the leftover
      // pile is what keeps cleanup() running. After removal the slot has
      // neither state nor leftovers, so a post-removal sweep would never
      // retry a rejected deletion and would leak the registration.
      const prefix = `qwen-${config.poolId}-${slot}-`;
      const identifiable = (name) => {
        const bare = name.replace(/^ecs-/, '');
        return bare.startsWith(prefix);
      };
      // Only sweep when every leftover carried this slot's identity
      // prefix (the scheme assumes poolId is unique per host). A foreign
      // or missing instance label means the pile may belong to another
      // pool sharing the host; deleting our slot's registrations by name
      // would then be guesswork, so stay blocked until the pile is gone.
      if (!orphanLabels.every(identifiable)) orphanSweepBlocked = true;
      else {
        // A registration not reported offline may belong to a live runner
        // outside this host's view; only sweep ones GitHub already reports
        // offline. The name test is the same naming scheme as
        // `validRunnerName` in the slot-state validation above (bare legacy
        // display name, or that name plus a `-<8 hex>` suffix); the three
        // copies change together.
        progress.phase = 'remote';
        const matching = (await listRunners()).filter(
          (runner) =>
            typeof runner.name === 'string' &&
            (runner.name === runnerName(slot) ||
              (runner.name.startsWith(`${runnerName(slot)}-`) &&
                /^[0-9a-f]{8}$/.test(
                  runner.name.slice(runnerName(slot).length + 1),
                ))),
        );
        if (matching.some((runner) => runner.status !== 'offline')) {
          progress.phase = 'local';
          // No refusal keeps the containers: a surviving container keeps the
          // runner heartbeating, so it would re-enter this same gate forever.
          // Keep one labelled network anchor per recovered identity, then
          // release compute; collapsing a multi-identity pile to one anchor
          // would hide the ambiguity and wedge later reconciliation.
          const anchored = new Set(await collectIdentities([], networks));
          for (const name of new Set(orphanLabels)) {
            if (!anchored.has(name)) await createNetwork(slot, name);
          }
          for (const id of containers) {
            await captureDiagnostics(id);
            await removeContainer(id);
          }
          if ((await listContainers(slot)).length)
            throw new Error('Container cleanup failed');
          progress.phase = 'identity';
          throw new Error(
            'Runner status unconfirmed; keeping a network anchor to retry',
          );
        }
        const owned = matching;
        if (new Set(owned.map((runner) => runner.name)).size !== owned.length) {
          progress.phase = 'identity';
          throw new Error(
            'Ambiguous runner identity; manual reconciliation required',
          );
        }
        for (const runner of owned) {
          if (!Number.isSafeInteger(runner.id) || runner.id < 1)
            throw new Error(
              'Ambiguous runner identity; manual reconciliation required',
            );
          await assertNotInterrupted();
          await assertOwnsSlotRecord();
          await assertStillOwner();
          await assertNotInterrupted();
          try {
            await gh([
              '-X',
              'DELETE',
              `/repos/${config.repo}/actions/runners/${runner.id}`,
            ]);
          } catch (error) {
            // Carry the status through the rewrap so a rate-limited sweep
            // picks the same backoff ladder as any other 403/429.
            const rejected = new Error(
              `Runner ${runner.id} deletion was rejected${
                error.status ? ` (HTTP ${error.status})` : ''
              }; retrying on the next cycle`,
              { cause: error },
            );
            rejected.status = error.status;
            if (error.limitMessage) rejected.limitMessage = true;
            if (error.remaining !== undefined)
              rejected.remaining = error.remaining;
            if (error.retry !== undefined) rejected.retry = error.retry;
            if (error.reset !== undefined) rejected.reset = error.reset;
            if (error.retryAt !== undefined) rejected.retryAt = error.retryAt;
            throw rejected;
          }
        }
      }
    }
    // Reconcile the slot's GitHub registration. Both call sites below use
    // it; each site's comment explains its placement and what a thrown
    // refusal leaves behind to retry — see `resourceAnchoredIdentity`.
    const reconcileRegistration = async () => {
      progress.phase = 'remote';
      const deferred = state.deferred;
      const settlement = ({ since, retryAt }) => {
        const overdue = Math.max(Date.now(), since) - since >= 600000;
        return Object.assign(
          new Error(
            overdue ? 'Runner settlement overdue' : 'Runner settlement pending',
          ),
          { retryAt, ...(overdue ? { issue: 'timeout' } : { pending: true }) },
        );
      };
      if (deferred?.retryAt > Date.now()) {
        const now = Date.now();
        const futureWindow = 5 * 60 * 1000;
        const farFuture =
          Math.max(
            deferred.since,
            deferred.updatedAt ?? deferred.since,
            deferred.retryAt - 60000,
          ) >
          now + futureWindow;
        if (
          farFuture ||
          (deferred.updatedAt === undefined && deferred.retryAt - now > 60000)
        ) {
          const since = Math.min(deferred.since, now);
          const delay = Math.min(60000, 10000 * 2 ** (deferred.attempts - 1));
          const retryAt = now + delay;
          progress.phase = 'local';
          await assertStillOwner();
          const deferredState = {
            ...scope(slot),
            name: state.name,
            runnerName: state.runnerName,
            runnerId: state.runnerId,
            uncertain: false,
            deferred: {
              since,
              attempts: deferred.attempts,
              retryAt,
              updatedAt: now,
            },
          };
          if (state.identityMarker) {
            await markOwnershipLostRejected(
              slot,
              state,
              deferredState.deferred,
            );
          } else await saveSlotOwned(slot, deferredState);
          throw settlement({ since, retryAt });
        }
        throw settlement(deferred);
      }
      const all = await listRunners();
      await assertNotInterrupted();
      await assertOwnsSlotRecord();
      progress.phase = 'identity';
      // A recorded runnerName is exact. A label-recovered identity carries
      // only the instance name: main registered under the bare display name,
      // this version under a suffixed one, so match either form and let the
      // runnerId checks below reject anything ambiguous. This is the third
      // copy of the naming scheme (`validRunnerName` in the slot-state
      // validation is the reference); the three change together.
      const matches = state.runnerName
        ? (runner) => runner.name === state.runnerName
        : (runner) =>
            runner.name === state.name ||
            runner.name === runnerName(slot) ||
            (typeof runner.name === 'string' &&
              runner.name.startsWith(`${runnerName(slot)}-`) &&
              /^[0-9a-f]{8}$/.test(
                runner.name.slice(runnerName(slot).length + 1),
              ));
      const runners = all
        .filter(matches)
        .filter(
          (runner) =>
            runner.id !== state.excludeRunnerId &&
            runner.name !== state.excludeRunnerName,
        );
      if (
        state.runnerId &&
        (runners.some((runner) => runner.id !== state.runnerId) ||
          all.some(
            (runner) => runner.id === state.runnerId && !matches(runner),
          ))
      )
        throw new Error(
          'Runner identity mismatch; manual reconciliation required',
        );
      if (
        runners.length > 1 ||
        runners.some(
          (runner) => !Number.isSafeInteger(runner.id) || runner.id < 1,
        )
      )
        throw new Error(
          'Ambiguous runner identity; manual reconciliation required',
        );
      if (
        state.rejected &&
        !state.rateLimited &&
        !state.identityMarker &&
        !state.runnerId
      )
        return;
      if (state.uncertain && !state.rejected && !runners.length)
        throw new Error(
          'JIT response was lost; runner not found, manual reconciliation required',
        );
      for (const runner of runners) {
        // A label-recovered identity (no recorded runnerName or runnerId) is
        // not state-anchored: an online match may belong to a live runner
        // outside this host's view, and a missing or unknown status must fail
        // closed. Nothing about this identity is persisted, so the check only
        // retries because the call below runs before the resources are
        // removed: the leftover pile is what brings the next cycle back here.
        // Identity checks above still see every match, so a mismatch stays
        // blocking.
        if (!state.runnerName && !state.runnerId && runner.status !== 'offline')
          throw new Error(
            `Runner ${runner.id} is not reported offline; keeping the recovered resources to retry`,
          );
        progress.phase = 'remote';
        const defer = async () => {
          const now = Date.now();
          const since = deferred?.since ?? now;
          const timeBase = Math.max(now, since);
          const attempts =
            timeBase - since >= 600000
              ? 4
              : Math.min(4, (deferred?.attempts ?? 0) + 1);
          const delay = Math.min(60000, 10000 * 2 ** (attempts - 1));
          const effectiveNow = Math.max(
            now,
            since,
            deferred?.updatedAt ?? 0,
            (deferred?.retryAt ?? 0) - delay,
          );
          const retryAt = effectiveNow + delay;
          progress.phase = 'local';
          await assertStillOwner();
          const deferredState = {
            ...scope(slot),
            name: state.name,
            runnerName: runner.name,
            runnerId: runner.id,
            uncertain: false,
            deferred: { since, attempts, retryAt, updatedAt: effectiveNow },
          };
          if (state.identityMarker) {
            await markOwnershipLostRejected(
              slot,
              state,
              deferredState.deferred,
            );
          } else await saveSlotOwned(slot, deferredState);
          throw settlement({ since, retryAt });
        };
        if (deferred && runner.busy === true) await defer();
        if (
          deferred &&
          (runner.busy !== false || runner.status !== 'offline')
        ) {
          progress.phase = 'remote';
          throw new Error('Runner release unconfirmed');
        }
        await assertNotInterrupted();
        await assertOwnsSlotRecord();
        await assertStillOwner();
        await assertNotInterrupted();
        try {
          await gh([
            '-X',
            'DELETE',
            `/repos/${config.repo}/actions/runners/${runner.id}`,
          ]);
        } catch (error) {
          if (
            error.status === 422 &&
            state.runnerId &&
            state.runnerName &&
            (runner.busy === true || error.runnerBusy === true)
          )
            await defer();
          const rejected = new Error(
            `Runner ${runner.id} deletion was rejected${
              error.status ? ` (HTTP ${error.status})` : ''
            }; retrying on the next cycle`,
            { cause: error },
          );
          rejected.status = error.status;
          if (error.limitMessage) rejected.limitMessage = true;
          if (error.remaining !== undefined)
            rejected.remaining = error.remaining;
          if (error.retry !== undefined) rejected.retry = error.retry;
          if (error.reset !== undefined) rejected.reset = error.reset;
          if (error.retryAt !== undefined) rejected.retryAt = error.retryAt;
          throw rejected;
        }
      }
    };
    // A label-recovered identity lives only in the resource labels, never in a
    // slot state file. Once the container and network are gone the next cycle
    // finds nothing to clean up and just replenishes the slot, leaking the
    // registration for good. Reconcile it while the resources still exist, so
    // a refusal or a rejected deletion leaves an anchor that keeps this slot
    // re-entering cleanup(). A state-anchored identity stays on the later
    // call site: deleting its registration before the container is stopped
    // would hit GitHub's "runner is busy" rejection for every watchdog kill.
    let registrationReconciled = false;
    const resourceAnchoredIdentity =
      Boolean(state?.name) && !state.runnerName && !state.runnerId;
    if (resourceAnchoredIdentity) {
      await assertOwnsSlotRecord();
      for (const id of containers) {
        await assertNotInterrupted();
        await captureDiagnostics(id);
      }
      await assertNotInterrupted();
      try {
        await reconcileRegistration();
        registrationReconciled = true;
        if (state?.name) knownRejected.set(slot, state.name);
      } catch (error) {
        if (error.ownershipLost) throw error;
        await assertStillOwner();
        if (interruptible && stopping) throw error;
        // No refusal keeps the CONTAINER. An online match backed by this
        // slot's OWN leftover container would otherwise never clear: the
        // retained container keeps heartbeating, so every cycle throws the
        // same gate. Remove the containers and keep the labelled network
        // as the retry anchor — the runner can now actually reach offline,
        // and the network keeps the next cycle in cleanup(). A permanent
        // identity refusal pins no compute either: the same error
        // resurfaces from the network anchor until a human reconciles, and
        // the registration is never deleted.
        // Persist nothing: a label-recovered identity has no valid state
        // shape (load() requires a runnerId unless uncertain), so the
        // labelled network alone anchors the retry for both refusal kinds.
        // Secure the anchor BEFORE removing the containers: a killed
        // `docker create` leaves a container-only pile, and if the anchor
        // creation failed after removal the slot would replenish and leak
        // the registration. With this order a failed creation still leaves
        // the containers to bring the next cycle back.
        const refusalPhase = progress.phase;
        const quotaRetryAt = error.retryAt ?? error.cause?.retryAt;
        await assertOwnsSlotRecord();
        try {
          progress.phase = 'local';
          if (!networks.length) {
            await createNetwork(slot, state.name);
          }
          for (const id of containers) {
            await assertStillOwner();
            if (interruptible && stopping) throw error;
            await removeContainer(id);
          }
          if ((await listContainers(slot)).length)
            throw new Error('Container cleanup failed');
          progress.phase = refusalPhase;
        } catch (anchorError) {
          if (
            quotaRetryAt !== undefined &&
            anchorError?.retryAt === undefined &&
            anchorError?.cause?.retryAt === undefined &&
            !anchorError?.ownershipLost &&
            !anchorError?.shutdownInterrupted
          ) {
            anchorError.retryAt = quotaRetryAt;
            anchorError.quotaPaused = true;
          }
          throw anchorError;
        }
        throw error;
      }
    }
    progress.phase = 'local';
    for (const id of containers) {
      if (!registrationReconciled) await assertNotInterrupted();
      if (!resourceAnchoredIdentity) await captureDiagnostics(id);
      if (!registrationReconciled) await assertNotInterrupted();
      await removeContainer(id);
    }
    if ((await listContainers(slot)).length)
      throw new Error('Container cleanup failed');
    if (orphanSweepBlocked) {
      progress.phase = 'identity';
      throw new Error(
        'Orphaned resources carry no unambiguous slot identity; manual reconciliation required',
      );
    }
    for (const id of networks) {
      if (!registrationReconciled) await assertNotInterrupted();
      await assertStillOwner();
      await assertOwnsSlotRecord();
      await run('docker', ['network', 'rm', id]);
    }
    if ((await listNetworks(slot)).length)
      throw new Error('Network cleanup failed');
    if (markerStates.length) {
      const currentState = state;
      await assertNotInterrupted();
      await assertOwnsSlotRecord();
      for (const markerState of markerStates) {
        await assertNotInterrupted();
        await assertOwnsSlotRecord();
        state = markerState;
        await reconcileRegistration();
        registrationReconciled = true;
        knownRejected.set(slot, state.name);
      }
      state = currentState;
    }
    if (state?.name && !resourceAnchoredIdentity) {
      await assertNotInterrupted();
      await reconcileRegistration();
      registrationReconciled = true;
      knownRejected.set(slot, state.name);
    }
    progress.phase = 'local';
    await assertStillOwner();
    await assertOwnsSlotRecord();
    await rm(slotPath(slot), { force: true });
    if (state?.name) {
      await rm(rejectedMarkerPath(slot, state.name), { force: true }).catch(
        () => {},
      );
      if (knownRejected.get(slot) === state.name) {
        knownRejected.delete(slot);
        knownRateLimited.delete(slot);
      }
    }
    for (const entry of await readdir(stateDir).catch(() => [])) {
      if (
        !entry.startsWith(`slot-${slot}.`) ||
        !entry.endsWith('.rejected.json')
      )
        continue;
      await rm(join(stateDir, entry), { force: true }).catch(() => {});
    }
    log(`slot ${slot}: cleaned`);
  }

  async function cycle(slot) {
    let earlyExit = false;
    await assertStillOwner();
    let state = await load(slot);
    if (
      state ||
      (await listContainers(slot)).length ||
      (await listNetworks(slot)).length ||
      (await slotHasRejectedMarkers(slot))
    ) {
      await assertStillOwner();
      await cleanup(slot, state);
    }
    if (stopping) return;
    if (dependencies.observeSlots || config.storage || config.minFreeInodes) {
      const { risk } = await storageReport();
      if (risk === 'quota') {
        throw new Error('Hard storage quota unavailable');
      }
      if (risk !== 'none' && risk !== 'unknown') {
        stop();
        throw new Error(`Storage admission refused: ${risk}`);
      }
    } else {
      const dockerRoot = (
        await run('docker', ['info', '--format', '{{.DockerRootDir}}'])
      ).trim();
      if (!isAbsolute(dockerRoot) || dockerRoot.includes('\n'))
        throw new Error('Invalid Docker Root Dir');
      const disk = await diskStats(dockerRoot);
      if (disk.bavail * disk.bsize < config.minDiskBytes)
        throw new Error(
          `Insufficient disk capacity on Docker Root Dir ${dockerRoot}`,
        );
    }
    await assertStillOwner();
    state = {
      ...scope(slot),
      name: `ecs-qwen-${config.poolId}-${slot}-${randomUUID()}`,
      runnerName: uniqueRunnerName(slot),
      createdAt: new Date().toISOString(),
      uncertain: true,
    };
    if (!(await saveSlotIfAbsent(slot, state))) throw slotReplacedError();
    try {
      await assertStillOwner();
    } finally {
      // No JIT request was sent. Never unlink a successor's slot record.
      if (stopping) await discardPreflight(slot, state);
    }
    if (stopping) return;
    let result;
    try {
      result = parseJson(
        await gh(
          [
            '-X',
            'POST',
            `/repos/${config.repo}/actions/runners/generate-jitconfig`,
          ],
          {
            name: state.runnerName,
            runner_group_id: config.runnerGroupId,
            labels: config.labels,
            work_folder: '_work',
          },
        ),
      );
    } catch (error) {
      let ownershipError;
      try {
        await assertStillOwner();
      } catch (caught) {
        ownershipError = caught;
      }
      // No registration was created. A list request during cooldown would
      // strand the preflight intent as an ambiguous lost JIT response.
      const rejected4xx =
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408 &&
        error.status !== 403 &&
        error.status !== 429;
      const rateLimited = Boolean(
        error.retryAt ||
          error.limitMessage ||
          error.remaining === 0 ||
          error.retry > 0,
      );
      const discard =
        error.status === 403 ||
        error.status === 429 ||
        (!error.status && rateLimited);
      let replaced = false;
      if (ownershipError) {
        if (rateLimited) state.rateLimited = true;
        let stillOwned = false;
        try {
          stillOwned = (await ownedSlotName(slot)) === state.name;
        } catch {
          // An unreadable slot record cannot prove ownership.
        }
        if (!stillOwned || discard || rejected4xx || rateLimited)
          await markOwnershipLostRejected(slot, state);
        throw ownershipError;
      }
      if (discard) {
        await discardPreflight(slot, state);
        const current = await ownedSlotName(slot).catch(() => null);
        if (current && current !== state.name) replaced = true;
      } else if (rejected4xx || rateLimited) {
        state.rejected = true;
        if (rateLimited) state.rateLimited = true;
        let rejectedSaved = false;
        let slotStillOwned = false;
        try {
          const current = await ownedSlotName(slot);
          if (current === state.name) {
            slotStillOwned = true;
            await saveSlotOwned(slot, state);
            rejectedSaved = true;
          } else if (current !== undefined) {
            replaced = true;
          }
        } catch (caught) {
          if (caught?.ownershipLost) {
            await markOwnershipLostRejected(slot, state);
            throw caught;
          }
          if (caught?.slotReplaced) {
            replaced = true;
            slotStillOwned = false;
          }
          knownRejected.set(slot, state.name);
          if (state.rateLimited) knownRateLimited.set(slot, state.name);
          log(
            `slot ${slot}: could not record rejected JIT (${caught.code ?? 'error'})`,
          );
        }
        if (!rateLimited || error.retryAt !== undefined) {
          try {
            await cleanup(slot, { ...state, uncertain: false }, false, false);
          } catch (cleanupError) {
            if (cleanupError?.ownershipLost) {
              if (!rejectedSaved) await markOwnershipLostRejected(slot, state);
              throw cleanupError;
            }
            if (cleanupError?.slotReplaced) {
              if (rateLimited) await markOwnershipLostRejected(slot, state);
              error.slotReplaced = true;
              throw error;
            }
            if (!rejectedSaved) {
              try {
                if ((await ownedSlotName(slot)) === state.name)
                  await saveSlotOwned(slot, state);
              } catch (caught) {
                if (caught?.ownershipLost) {
                  await markOwnershipLostRejected(slot, state);
                  throw caught;
                }
                if (caught?.slotReplaced)
                  await markOwnershipLostRejected(slot, state);
                knownRejected.set(slot, state.name);
                if (state.rateLimited) knownRateLimited.set(slot, state.name);
                log(
                  `slot ${slot}: could not record rejected JIT (${caught.code ?? 'error'})`,
                );
              }
            }
            if (cleanupError?.shutdownInterrupted) throw cleanupError;
            const failure = new Error(cleanupError.message, { cause: error });
            failure.status = cleanupError.status;
            if (cleanupError.limitMessage) failure.limitMessage = true;
            if (cleanupError.remaining !== undefined)
              failure.remaining = cleanupError.remaining;
            if (cleanupError.retry !== undefined)
              failure.retry = cleanupError.retry;
            if (cleanupError.reset !== undefined)
              failure.reset = cleanupError.reset;
            if (cleanupError.retryAt !== undefined)
              failure.retryAt = cleanupError.retryAt;
            if (cleanupError.issue !== undefined)
              failure.issue = cleanupError.issue;
            if (cleanupError.pending) failure.pending = true;
            if (cleanupError.quotaPaused) failure.quotaPaused = true;
            const current = await ownedSlotName(slot).catch(() => undefined);
            if (current !== undefined && current !== state.name) {
              failure.slotReplaced = true;
              await markOwnershipLostRejected(slot, state);
            }
            throw failure;
          }
        } else if (!rejectedSaved && !slotStillOwned) {
          await markOwnershipLostRejected(slot, state);
        }
      } else {
        try {
          await cleanup(slot, state, false, false);
        } catch (cleanupError) {
          if (cleanupError?.slotReplaced) {
            await markOwnershipLostRejected(slot, state);
            error.slotReplaced = true;
            throw error;
          }
          throw cleanupError;
        }
      }
      if (replaced) error.slotReplaced = true;
      throw error;
    }
    let createdNetworkId;
    let createdContainerId;
    let rolledBack = false;
    const rollbackProvisioning = async () => {
      if (rolledBack) return;
      rolledBack = true;
      if (createdContainerId)
        await run('docker', ['rm', '-f', '-v', createdContainerId]).catch(
          () => {},
        );
      if (createdNetworkId)
        await run('docker', ['network', 'rm', createdNetworkId]).catch(
          () => {},
        );
      if (Number.isSafeInteger(result?.runner?.id) && result.runner.id > 0) {
        state.runnerId = result.runner.id;
        state.uncertain = false;
        try {
          await gh([
            '-X',
            'DELETE',
            `/repos/${config.repo}/actions/runners/${result.runner.id}`,
          ]);
        } catch {
          state.rejected = true;
          await markOwnershipLostRejected(slot, state);
        }
      }
    };
    let provisionError = null;
    try {
      await assertStillOwner();
      if (
        result?.runner?.name !== state.runnerName ||
        !Number.isSafeInteger(result.runner.id) ||
        result.runner.id < 1
      )
        throw new Error('Invalid JIT runner identity');
      if ((await ownedSlotName(slot)) !== state.name) throw slotReplacedError();
      state.runnerId = result.runner.id;
      state.uncertain = false;
      await saveSlotOwned(slot, state);
      if (!result.encoded_jit_config)
        throw new Error('GitHub returned no JIT configuration');
      const networkId = await createNetwork(slot, state.name);
      if (!networkId) throw new Error('Docker returned no network ID');
      createdNetworkId = networkId;
      if ((await ownedSlotName(slot)) !== state.name) throw slotReplacedError();
      await assertStillOwner();
      state.networkId = networkId;
      await saveSlotOwned(slot, state);
      await assertStillOwner();
      if ((await ownedSlotName(slot)) !== state.name) throw slotReplacedError();
      const env = {
        ...process.env,
        RUNNER_JIT_CONFIG: result.encoded_jit_config,
      };
      delete env.GH_TOKEN;
      delete env.GITHUB_TOKEN;
      const id = (
        await run(
          'docker',
          [
            'create',
            ...(hard ? ['--storage-opt', `size=${config.storage.bytes}`] : []),
            '--init',
            '--network',
            networkId,
            '--label',
            `qwen.pool=${config.poolId}`,
            '--label',
            `qwen.slot=${slot}`,
            '--label',
            `qwen.instance=${state.name}`,
            '--cpus',
            String(config.cpus),
            '--memory',
            config.memory,
            '--pids-limit',
            String(config.pidsLimit),
            '--log-driver',
            'json-file',
            '--log-opt',
            'max-size=10m',
            '--log-opt',
            'max-file=3',
            '--env',
            'RUNNER_JIT_CONFIG',
            ...(config.proxy?.http ? ['--env', 'HTTP_PROXY'] : []),
            ...(config.proxy?.https ? ['--env', 'HTTPS_PROXY'] : []),
            ...(config.proxy?.noProxy ? ['--env', 'NO_PROXY'] : []),
            config.image,
          ],
          { env },
        ).catch((error) => {
          if (hard && quotaRefused(error)) trip('quota');
          throw error;
        })
      ).trim();
      if (!id) throw new Error('Docker returned no container ID');
      if (remoteSsh && !DOCKER_CONTAINER_ID.test(id))
        throw new Error('Invalid container ID from remote Docker');
      createdContainerId = id;
      await assertStillOwner();
      if ((await ownedSlotName(slot)) !== state.name) throw slotReplacedError();
      state.containerId = id;
      await saveSlotOwned(slot, state);
      if (hard) {
        const applied = await run('docker', [
          'inspect',
          '--format',
          '{{index .HostConfig.StorageOpt "size"}}',
          id,
        ]);
        if (applied.trim() !== String(config.storage.bytes)) {
          trip('quota');
          throw new Error('Hard storage quota not confirmed');
        }
      }
      await assertStillOwner();
      if ((await ownedSlotName(slot)) !== state.name) throw slotReplacedError();
      if (!stopping) {
        await run('docker', ['start', id]);
        if ((await ownedSlotName(slot)) !== state.name)
          throw slotReplacedError();
        log(
          `slot ${slot}: started runner ${state.runnerName}, id ${state.runnerId}, container ${id}`,
        );
        let nextHealthCheck = Date.now() + config.ttlSeconds * 1000;
        let nextDrainCheck = 0;
        let idleSince;
        let retireRefusalLogged;
        let stoppedIdle = false;
        let stoppedByExit = false;
        let exitCode;
        let waitWarningLogged = false;
        // `docker top` observes processes, not the assignment queue, so an
        // idle probe alone cannot prove GitHub will not hand this online
        // runner a job in the gap before the container is removed. Deleting
        // the registration is the server-side gate: only an accepted DELETE
        // proves the runner is no longer assignable, and only then may the
        // container stop. Busy (422) means a job may have just been
        // assigned; 403/429 mean the answer is unknown. So does 404: GitHub
        // hides resources the credential cannot see, so a revoked repo
        // access looks exactly like a registration that is gone, and the
        // registration may still be online taking jobs. Unconfirmed answers
        // keep the container draining and retry, and the deadline still
        // forces the shutdown. Returns the refusal error, or undefined when
        // GitHub accepted the deletion.
        const retireRegistration = async () => {
          await assertStillOwner();
          try {
            await gh([
              '-X',
              'DELETE',
              `/repos/${config.repo}/actions/runners/${state.runnerId}`,
            ]);
            return undefined;
          } catch (error) {
            return error;
          }
        };
        const controller = new AbortController();
        // Over remote SSH Docker, holding one long-lived `docker wait` per slot
        // exhausts sshd MaxSessions/MaxStartups and breaks on transient drops.
        // Poll container state on a 5 s cadence instead; local unix sockets
        // keep the zero-cost blocking `docker wait`.
        const inspectContainerExit = async () => {
          try {
            const status = parseJson(
              await run('docker', [
                'inspect',
                '--format',
                '{{json .State}}',
                id,
              ]),
            );
            if (status.Status === 'exited' || status.Status === 'dead') {
              return {
                exited: true,
                code: Number.isInteger(status.ExitCode)
                  ? status.ExitCode
                  : null,
              };
            }
            return { exited: false };
          } catch (error) {
            if (/No such container/i.test(error?.stderr || '')) {
              return { exited: true, code: null };
            }
            try {
              if (!(await listContainers(slot)).includes(id)) {
                return { exited: true, code: null };
              }
            } catch {
              // Docker being unavailable is not proof of container exit.
            }
            return { unconfirmed: true };
          }
        };
        const watch = () =>
          run('docker', ['wait', id], {
            timeout: 0,
            signal: controller.signal,
          }).then(
            (output) => {
              const status = output.trim();
              return /^\d+$/.test(status) && Number(status) <= 255
                ? { code: Number(status) }
                : {};
            },
            () => ({}),
          );
        let watching = remoteSsh ? null : watch();
        let nextStateCheck = 0;
        let nextObservation = 0;
        let stopLayerTimer;
        try {
          if ((dependencies.observeSlots || config.storage) && !remoteSsh) {
            let nextLayerAt = 0;
            const scanLayer = () => {
              const now = storageNow();
              if (
                controller.signal.aborted ||
                layerScans.has(slot) ||
                now < nextLayerAt
              )
                return;
              nextLayerAt = now + 10000;
              const scan = {};
              layerScans.set(slot, scan);
              void observeLayer(slot, id, controller.signal).finally(() => {
                if (layerScans.get(slot) === scan) layerScans.delete(slot);
                if (!controller.signal.aborted && storageNow() >= nextLayerAt)
                  scanLayer();
              });
            };
            scanLayer();
            stopLayerTimer = startLayerTimer(scanLayer);
          }
          while (Date.now() < stopAt) {
            await assertStillOwner();
            if (
              dependencies.observeSlots &&
              !remoteSsh &&
              Date.now() >= nextObservation
            ) {
              nextObservation = Date.now() + 5000;
              void observeSlot(slot, id, state.runnerId, controller.signal);
            }
            if (remoteSsh) {
              if (Date.now() >= nextStateCheck) {
                nextStateCheck = Date.now() + remotePollMs;
                const inspected = await inspectContainerExit();
                if (inspected.exited) {
                  exitCode = inspected.code;
                  stoppedByExit = true;
                  break;
                }
                if (inspected.unconfirmed) {
                  if (!waitWarningLogged) {
                    log(
                      `WATCHDOG ALERT slot ${slot}: container exit unconfirmed; keeping it and retrying`,
                    );
                    waitWarningLogged = true;
                  }
                } else {
                  waitWarningLogged = false;
                }
              }
            } else {
              const result = await Promise.race([
                watching,
                wait(1000).then(() => null),
              ]);
              if (result) {
                if (result.code !== undefined) {
                  exitCode = result.code;
                  stoppedByExit = true;
                  break;
                }
                // A failed wait client is not proof that the container exited.
                const inspected = await inspectContainerExit();
                if (inspected.exited) {
                  exitCode = inspected.code;
                  stoppedByExit = true;
                  break;
                }
                if (!waitWarningLogged) {
                  log(
                    `WATCHDOG ALERT slot ${slot}: container exit unconfirmed; keeping it and retrying`,
                  );
                  waitWarningLogged = true;
                }
                await wait(1000);
                watching = watch();
              }
            }
            if (Date.now() >= nextHealthCheck) {
              nextHealthCheck = Date.now() + 300000;
              try {
                const runner = parseJson(
                  await gh([
                    `/repos/${config.repo}/actions/runners/${state.runnerId}`,
                  ]),
                );
                if (
                  runner.id !== state.runnerId ||
                  runner.name !== state.runnerName ||
                  runner.status !== 'online'
                )
                  throw new Error(
                    'runner identity or online status unconfirmed',
                  );
              } catch (error) {
                const retryAt = error?.retryAt ?? error?.cause?.retryAt;
                if (retryAt) {
                  if (retryAt > Date.now())
                    nextHealthCheck = Math.min(retryAt, Date.now() + 300000);
                } else {
                  log(
                    `WATCHDOG ALERT slot ${slot}: runner health unconfirmed; container retained for inspection`,
                  );
                }
              }
            }
            if (
              stopping &&
              config.drainTimeoutSeconds > 0 &&
              Date.now() >= nextDrainCheck
            ) {
              nextDrainCheck = Date.now() + drainPollMs;
              if (await containerHasWorker(id)) idleSince = undefined;
              else if (idleSince === undefined) idleSince = Date.now();
              else if (Date.now() - idleSince >= drainPollMs) {
                const refusal = await retireRegistration();
                if (!refusal) {
                  stoppedIdle = true;
                  log(`slot ${slot}: idle; stopping the runner for shutdown`);
                  break;
                }
                // A refused retirement is not proof the slot is free: a job
                // could have been assigned after the probe. Start the idle
                // window over so the next decision needs a fresh two-poll
                // observation, and keep draining until the deadline.
                idleSince = undefined;
                const refusalKey = refusal.status ?? 'unknown';
                if (refusalKey !== retireRefusalLogged) {
                  retireRefusalLogged = refusalKey;
                  log(
                    `slot ${slot}: runner registration not retired${
                      refusal.status ? ` (HTTP ${refusal.status})` : ''
                    }; keeping the container and draining`,
                  );
                }
                if (refusal.retryAt && refusal.retryAt > Date.now())
                  nextDrainCheck = refusal.retryAt;
                else if (
                  [403, 404, 429].includes(refusal.status) ||
                  refusal.limitMessage ||
                  refusal.remaining === 0 ||
                  refusal.retry > 0
                )
                  nextDrainCheck = Date.now() + backoffDelay(1, true);
              }
            }
            if (remoteSsh && Date.now() < stopAt) {
              await wait(1000);
            }
          }
        } finally {
          stopLayerTimer?.();
          observations.delete(slot);
          layers.delete(slot);
          layerScans.delete(slot);
          controller.abort();
        }
        if (
          stopping &&
          config.drainTimeoutSeconds > 0 &&
          !stoppedIdle &&
          !stoppedByExit
        )
          log(
            `slot ${slot}: drain window elapsed; stopping a runner with a job in flight`,
          );
        if (exitCode !== undefined && exitCode !== 0) {
          earlyExit = true;
          log(
            `slot ${slot}: runner exit status ${exitCode ?? 'unknown'}; next JIT request is delayed`,
          );
        }
      }
    } catch (error) {
      if (error?.slotReplaced) {
        await rollbackProvisioning();
      } else if (error?.ownershipLost) {
        const current = await ownedSlotName(slot).catch(() => null);
        if (current !== state.name) await rollbackProvisioning();
      }
      provisionError = error;
    }
    // A displaced manager must not clean up: the new owner takes over the
    // slot, so removing containers, networks or the registration here would
    // race the owner. Normal shutdown and error paths still clean up.
    if (!lostOwnership) {
      await assertStillOwner();
      try {
        await cleanup(slot, state, false, false);
      } catch (cleanupError) {
        if (cleanupError?.slotReplaced) await rollbackProvisioning();
        throw cleanupError;
      }
    }
    if (provisionError) throw provisionError;
    return { earlyExit };
  }

  function isProcessAlive(pid) {
    if (!Number.isInteger(pid) || pid < 1) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error.code === 'EPERM';
    }
  }

  // A lock token is "pid:uuid"; only a live process can own the lock. Empty
  // or unparseable residue is stale and reclaimable.
  const isLiveToken = (text) => {
    const pid = Number(text.split(':')[0]);
    return Number.isInteger(pid) && pid >= 1 && isProcessAlive(pid);
  };

  // Serialize the stale-token check and removal. A regular claimant can only
  // link into an empty path, so it can't replace a token being checked here.
  async function reclaimManagerLock() {
    const reclaimPath = `${lockPath}.reclaim`;
    try {
      await mkdir(reclaimPath, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      throw new Error(
        `Could not acquire manager lock: reclaim guard exists at ${reclaimPath}`,
      );
    }
    try {
      let owner;
      try {
        owner = await readFile(lockPath, 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
      }
      const ownerToken = owner;
      const ownerTrimmed = ownerToken.trim();
      const ownStaleToken =
        Number(ownerTrimmed.split(':')[0]) === process.pid &&
        releasedLockTokens.has(ownerToken);
      if (isLiveToken(ownerTrimmed) && !ownStaleToken) {
        throw new Error('Could not acquire manager lock');
      }
      await rm(lockPath);
      releasedLockTokens.delete(ownerToken);
    } finally {
      await rmdir(reclaimPath);
    }
  }

  async function claimManagerLock() {
    const token = `${process.pid}:${randomUUID()}\n`;
    const tempPath = `${lockPath}.${process.pid}.${randomUUID()}`;
    try {
      await writeFile(tempPath, token, { flag: 'wx', mode: 0o600 });
      try {
        await link(tempPath, lockPath);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        await reclaimManagerLock();
        try {
          await link(tempPath, lockPath);
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          throw new Error('Could not acquire manager lock');
        }
      }
      return token;
    } finally {
      try {
        await rm(tempPath, { force: true });
      } catch {
        // Preserve the lock outcome; a leftover temp file holds no lock.
      }
    }
  }

  async function releaseToken(token) {
    try {
      const current = await readFile(lockPath, 'utf8');
      if (current === token) {
        try {
          await rm(lockPath, { force: true });
          releasedLockTokens.delete(token);
        } catch {
          releasedLockTokens.add(token);
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') releasedLockTokens.add(token);
    }
  }

  async function acquirePidLock() {
    const token = await claimManagerLock();
    return { token, release: () => releaseToken(token) };
  }

  async function acquireLock() {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await mkdir(logDir, { recursive: true, mode: 0o700 });
    const child = spawn('flock', ['-n', flockPath, 'cat'], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    try {
      await new Promise((resolveLock, reject) => {
        child.once('error', reject);
        child.once('exit', () =>
          reject(new Error('Could not acquire manager lock')),
        );
        child.stdout.once('data', resolveLock);
        child.stdin.on('error', () => {});
        child.stdin.write('locked\n');
      });
    } catch (error) {
      if (error.code === 'ENOENT') return acquirePidLock();
      throw error;
    }

    // Publish the ownership token through the same atomic link() as the PID
    // fallback, so both protocols exclude each other through manager.lock.
    let token;
    try {
      token = await claimManagerLock();
    } catch (error) {
      child.stdin.end();
      throw error;
    }

    return {
      token,
      release: async () => {
        await releaseToken(token);
        child.stdin.end();
        await new Promise((resolveExit) => {
          if (child.exitCode !== null || child.signalCode !== null)
            resolveExit();
          else child.once('exit', resolveExit);
        });
      },
    };
  }

  async function recoverFleetPool(runSlots, cleanupOnly) {
    const path = join(stateDir, 'fleet-pool.json');
    const saved = await readFile(path, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    // A recovery probe must not claim an unmarked directory with legacy slots.
    if (saved === undefined && cleanupOnly) return;
    if (saved !== undefined) {
      let previous;
      try {
        previous = JSON.parse(saved);
      } catch {
        throw new Error('Invalid fleet pool state');
      }
      const isFleetPool = (id) =>
        typeof id === 'string' && FLEET_POOL_ID.test(id);
      if (
        typeof previous?.repo !== 'string' ||
        !isFleetPool(previous.poolId) ||
        (previous.retiredPools !== undefined &&
          (!Array.isArray(previous.retiredPools) ||
            !previous.retiredPools.every(isFleetPool)))
      )
        throw new Error('Invalid fleet pool state');
      const { repo, poolId } = previous;
      retiredPools = new Set(previous.retiredPools);
      const changed =
        poolId !== config.poolId ||
        repo.toLowerCase() !== config.repo.toLowerCase();
      if (changed) {
        // Only this locked state directory can identify a predecessor. Keep
        // that identity on disk until all its slots have been retired.
        const current = config;
        try {
          config = { ...current, repo, poolId };
          validate(config);
          await runSlots(true);
        } finally {
          config = current;
        }
        retiredPools.add(poolId);
        retiredPools.delete(config.poolId);
      }
      // A shared log directory may also hold diagnostics from unrelated pools.
      if (retiredPools.size) {
        await assertStillOwner();
        try {
          retiredPools = await pruneLogs();
        } catch (error) {
          log(`could not prune retired runner diagnostics: ${error.message}`);
        }
      }
      if (
        !changed &&
        retiredPools.size === (previous.retiredPools?.length ?? 0)
      )
        return;
    }
    await assertStillOwner();
    await writeState(path, {
      repo: config.repo,
      poolId: config.poolId,
      retiredPools: [...retiredPools],
    });
  }

  async function start(options = {}) {
    cleanupOnlyMode = Boolean(options.cleanupOnly);
    async function runSlots(cleanupOnly) {
      const slots = (
        await run('docker', [
          'ps',
          '-a',
          '--filter',
          `label=qwen.pool=${config.poolId}`,
          '--format',
          '{{.Label "qwen.slot"}}',
        ])
      )
        .trim()
        .split('\n')
        .filter(Boolean);
      const entries = await readdir(stateDir);
      const states = entries
        .map((name) => name.match(/^slot-(\d+)\.json$/)?.[1])
        .filter(Boolean);
      const markerSlots = entries
        .map(
          (name) =>
            name.match(/^slot-(\d+)\.[0-9a-f]{16}\.rejected\.json$/)?.[1],
        )
        .filter(Boolean);
      const networkSlots = await Promise.all(
        (await listNetworks()).map(async (id) =>
          (
            await run('docker', [
              'network',
              'inspect',
              '--format',
              '{{index .Labels "qwen.slot"}}',
              id,
            ])
          ).trim(),
        ),
      );
      // Recovery must retire old slots even if the operator lowered capacity.
      // Marker-only slots hold no resources and cannot block normal capacity.
      const resourceSlots = [
        ...new Set([...slots, ...states, ...networkSlots]),
      ];
      const localSlots = cleanupOnly
        ? [...new Set([...resourceSlots, ...markerSlots])]
        : resourceSlots;
      const limit = cleanupOnly ? MAX_SLOTS : config.slots;
      if (
        localSlots.some(
          (slot) => !/^[1-9]\d*$/.test(slot) || Number(slot) > limit,
        )
      ) {
        throw new Error(
          'Pool contains resources outside configured slots; reconcile before starting',
        );
      }
      const markerOnlySlots = [
        ...new Set(
          markerSlots
            .map(Number)
            .filter(
              (slot) =>
                Number.isSafeInteger(slot) && slot > 0 && slot > config.slots,
            ),
        ),
      ];
      // A failed slot must not clear the ownership check while sibling slots
      // are still returning from GitHub or Docker.
      const targetSlots = cleanupOnly
        ? localSlots.map(Number)
        : [
            ...Array.from({ length: config.slots }, (_, i) => i + 1),
            ...markerOnlySlots,
          ];
      const cleanupOverflowSlot = async (slot) => {
        let consecutiveFailures = 0;
        while (!stopping) {
          await assertStillOwner();
          try {
            await cleanup(slot, await load(slot), true);
            for (;;) {
              const markers = (await readdir(stateDir).catch(() => [])).filter(
                (name) =>
                  name.startsWith(`slot-${slot}.`) &&
                  name.endsWith('.rejected.json'),
              );
              if (!markers.length) break;
              const before = markers.length;
              await cleanup(slot, null, true);
              const after = (await readdir(stateDir).catch(() => [])).filter(
                (name) =>
                  name.startsWith(`slot-${slot}.`) &&
                  name.endsWith('.rejected.json'),
              ).length;
              if (after >= before) break;
            }
            return;
          } catch (error) {
            if (error.ownershipLost || error.slotReplaced) {
              if (error.slotReplaced) stop();
              throw error;
            }
            if (error.shutdownInterrupted || stopping) return;
            if (error.pending) {
              await interruptibleWait(slot, error.retryAt - Date.now(), true);
              continue;
            }
            consecutiveFailures++;
            const retryAt = error.retryAt ?? error.cause?.retryAt;
            const rateLimited = [error, error.cause].some(
              (cause) =>
                cause?.status === 429 ||
                cause?.limitMessage === true ||
                cause?.remaining === 0 ||
                cause?.retry > 0 ||
                (cause?.status === 403 && cause?.retry !== undefined),
            );
            const now = Date.now();
            const rateLimitWait =
              retryAt > now &&
              error.issue !== 'timeout' &&
              error.cause?.issue !== 'timeout';
            const delay = rateLimitWait
              ? retryAt - now + Math.round(Math.random() * 5000)
              : backoffDelay(consecutiveFailures, rateLimited);
            log(
              `slot ${slot}: ${error.message}; retrying in ${Math.round(delay / 1000)}s without replenishing`,
            );
            await interruptibleWait(slot, delay);
          }
        }
      };
      const results = await Promise.allSettled(
        targetSlots.map(async (slot) => {
          if (cleanupOnly) {
            try {
              await assertStillOwner();
              await cleanup(slot, await load(slot), true);
              for (;;) {
                const markers = (
                  await readdir(stateDir).catch(() => [])
                ).filter(
                  (name) =>
                    name.startsWith(`slot-${slot}.`) &&
                    name.endsWith('.rejected.json'),
                );
                if (!markers.length) break;
                const before = markers.length;
                await cleanup(slot, null, true);
                const after = (await readdir(stateDir).catch(() => [])).filter(
                  (name) =>
                    name.startsWith(`slot-${slot}.`) &&
                    name.endsWith('.rejected.json'),
                ).length;
                if (after >= before) break;
              }
              return;
            } catch (error) {
              if (error?.slotReplaced) stop();
              throw error;
            }
          }
          if (slot > config.slots) {
            await cleanupOverflowSlot(slot);
            return;
          }
          let failures = 0;
          let lastMessage;
          let consecutiveFailures = 0;
          let stalledSince;
          let stallAlerted = false;
          while (!stopping) {
            await assertStillOwner();
            try {
              const result = await cycle(slot);
              failures = 0;
              lastMessage = undefined;
              consecutiveFailures = 0;
              stalledSince = undefined;
              stallAlerted = false;
              if (result?.earlyExit && !stopping) {
                log(`slot ${slot}: backing off 60 s before replenishing`);
                await interruptibleWait(slot, 60000);
              }
            } catch (error) {
              // Ownership loss and slot replacement are fatal, not retryable
              // slot failures: let them escape so start() rejects and the
              // supervisor sees them.
              if (
                error.ownershipLost ||
                error.shutdownInterrupted ||
                error.slotReplaced
              ) {
                if (error.slotReplaced) stop();
                throw error;
              }
              if (error.pending) {
                await interruptibleWait(slot, error.retryAt - Date.now(), true);
                continue;
              }
              failures = error.message === lastMessage ? failures + 1 : 1;
              if (failures === 1) {
                stalledSince = Date.now();
                stallAlerted = false;
              }
              lastMessage = error.message;
              // Two counters, two jobs: `failures` counts consecutive
              // identical messages and anchors the stall clock, while
              // `consecutiveFailures` counts every consecutive failure and
              // sizes the backoff, so a slot whose error text keeps changing
              // still escalates instead of restarting from the base delay.
              consecutiveFailures += 1;
              const retryAt = error.retryAt ?? error.cause?.retryAt;
              const rateLimited = [error, error.cause].some(
                (cause) =>
                  cause?.status === 429 ||
                  cause?.limitMessage === true ||
                  cause?.remaining === 0 ||
                  cause?.retry > 0 ||
                  (cause?.status === 403 && cause?.retry !== undefined),
              );
              const now = Date.now();
              const rateLimitWait =
                retryAt > now &&
                error.issue !== 'timeout' &&
                error.cause?.issue !== 'timeout';
              if (rateLimitWait) {
                // Waiting out a GitHub quota reset is expected, not a stall.
                // Deferred-settlement timeouts also carry retryAt and must
                // still be counted as stalls.
                stalledSince = Date.now();
                stallAlerted = false;
              }
              const delay = rateLimitWait
                ? retryAt - now + Math.round(Math.random() * 5000)
                : backoffDelay(consecutiveFailures, rateLimited);
              if (!stallAlerted && Date.now() - stalledSince >= stallAlertMs) {
                stallAlerted = true;
                log(
                  `STALL ALERT slot ${slot}: no runner replenished for ${Math.round((Date.now() - stalledSince) / 1000)}s across ${failures} consecutive identical failures ` +
                    `(${error.message}); this slot serves no jobs until it is reconciled`,
                );
              } else
                log(
                  `slot ${slot}: ${error.message}; retrying in ${Math.round(delay / 1000)}s without replenishing`,
                );
              await interruptibleWait(slot, delay);
              if (rateLimitWait) {
                // The cooldown itself must not count toward a later stall.
                stalledSince = Date.now();
                stallAlerted = false;
              }
            }
          }
        }),
      );
      const failures = results
        .filter((result) => result.status === 'rejected')
        .map((result) => result.reason);
      const activeFailures = failures.filter((error) => !error?.pending);
      const hasRetry = (error) =>
        Boolean(error?.retryAt ?? error?.cause?.retryAt);
      const isQuotaFailure = (error) =>
        !error?.ownershipLost &&
        !error?.slotReplaced &&
        !error?.shutdownInterrupted &&
        error?.issue !== 'timeout' &&
        error?.cause?.issue !== 'timeout' &&
        hasRetry(error);
      const quotaFailure = activeFailures.find(isQuotaFailure);
      const failure =
        activeFailures.find((error) => error?.slotReplaced) ??
        activeFailures.find((error) => error?.ownershipLost) ??
        activeFailures.find(
          (error) => !error?.shutdownInterrupted && !hasRetry(error),
        ) ??
        activeFailures.find(
          (error) => !error?.shutdownInterrupted && error?.quotaPaused === true,
        ) ??
        activeFailures.find(
          (error) => !error?.shutdownInterrupted && isQuotaFailure(error),
        ) ??
        activeFailures[0];
      if (
        failure &&
        quotaFailure &&
        !failure.ownershipLost &&
        !failure.slotReplaced &&
        !hasRetry(failure)
      ) {
        failure.retryAt ??= quotaFailure.retryAt ?? quotaFailure.cause?.retryAt;
        failure.quotaPaused = true;
      }
      if (failure) throw failure;
      if (failures[0]) throw failures[0];
    }
    const lock = await acquireLock();
    lockToken = lock.token;
    try {
      // Confirm the published token before scanning or recovering the pool.
      let held = null;
      try {
        held = (await readFile(lockPath, 'utf8')).trim();
      } catch {
        held = null;
      }
      if (held !== lock.token.trim()) {
        throw new Error('Could not acquire manager lock');
      }
      if (dependencies.fleetNodeId)
        await recoverFleetPool(runSlots, options.cleanupOnly);
      await runSlots(options.cleanupOnly);
    } finally {
      await lock.release();
      lockToken = null;
    }
  }
  function stop() {
    stopping = true;
    jobScan?.abort();
    clearTimeout(jobExpiry);
    jobs.clear();
    const drainMs = cleanupOnlyMode
      ? 0
      : (config.drainTimeoutSeconds ?? 0) * 1000;
    const graceMs = cleanupOnlyMode ? 0 : config.shutdownGraceSeconds * 1000;
    if (drainMs > 0)
      log(
        `draining up to ${Math.round((drainMs + graceMs) / 1000)}s for in-flight jobs`,
      );
    stopAt = Math.min(stopAt, Date.now() + drainMs + graceMs);
  }
  return {
    start,
    stop,
    cycle,
    cleanup,
    slotUsage,
    storageReport,
    cleanupStatus,
  };
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    if (!process.env.GH_TOKEN?.trim()) throw new Error('GH_TOKEN is required');
    const config = JSON.parse(
      await readFile(resolve(process.argv[2] || ''), 'utf8'),
    );
    const manager = createManager(config);
    process.on('SIGTERM', manager.stop);
    process.on('SIGINT', manager.stop);
    await manager.start();
  } catch (error) {
    console.error(`manager: ${error.message}`);
    process.exitCode = 1;
  }
}
