import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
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
import { fileURLToPath } from 'node:url';
import { isPrivateIpv4, startSlotModelProxy } from './model-proxy.mjs';

const DOCKER_CONTAINER_ID = /^[0-9a-f]{64}$/;

const sleep = (ms) =>
  new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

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
        const status = Number(stderr.match(/HTTP (\d{3})/)?.[1] || 0);
        const error = new Error(
          `${program} failed (exit ${code}${status ? `, HTTP ${status}` : ''})`,
        );
        error.status = status;
        error.exitCode = code;
        error.stderr = stderr.slice(0, 8192);
        reject(error);
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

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
    !/^[\w.-]+\/[\w.-]+$/.test(c.repo || '') ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,39}$/.test(c.poolId || '') ||
    !/^(?:[a-zA-Z0-9][a-zA-Z0-9._:/-]*@)?sha256:[a-f0-9]{64}$/.test(
      c.image || '',
    ) ||
    !Number.isInteger(c.slots) ||
    c.slots < 1 ||
    c.slots > 64 ||
    !Number.isInteger(c.runnerGroupId) ||
    c.runnerGroupId < 1 ||
    !Array.isArray(c.labels) ||
    !c.labels.length ||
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
  if (c.modelProxy !== undefined) {
    if (
      typeof c.modelProxy !== 'object' ||
      c.modelProxy === null ||
      Array.isArray(c.modelProxy)
    )
      throw new Error('Invalid modelProxy configuration');
    // Keep model-access tokens off the shared no-AK external CI pool.
    if (c.labels.includes('ecs-qwen-ephemeral'))
      throw new Error(
        'modelProxy requires a dedicated runner label instead of ecs-qwen-ephemeral',
      );
    const {
      upstreamBaseUrl,
      upstreamApiKeyFile,
      bindHost,
      clientHost,
      allowedModels,
      maxRequests,
      maxConcurrent,
      idleTimeoutMs,
      ttlSeconds,
    } = c.modelProxy;
    let parsedUpstream;
    try {
      parsedUpstream = new URL(upstreamBaseUrl);
    } catch {
      parsedUpstream = null;
    }
    if (
      !parsedUpstream ||
      (parsedUpstream.protocol !== 'https:' &&
        parsedUpstream.protocol !== 'http:') ||
      parsedUpstream.username ||
      parsedUpstream.password
    )
      throw new Error('Invalid modelProxy.upstreamBaseUrl');
    if (
      typeof upstreamApiKeyFile !== 'string' ||
      !isAbsolute(upstreamApiKeyFile) ||
      upstreamApiKeyFile.includes('\n')
    )
      throw new Error('Invalid modelProxy.upstreamApiKeyFile');
    if (bindHost !== undefined && !isPrivateIpv4(bindHost))
      throw new Error('Invalid modelProxy.bindHost');
    if (c.dockerHost !== undefined && bindHost === undefined)
      throw new Error(
        'modelProxy.bindHost is required when dockerHost is configured',
      );
    if (
      clientHost !== undefined &&
      (typeof clientHost !== 'string' || !clientHost || /\s/.test(clientHost))
    )
      throw new Error('Invalid modelProxy.clientHost');
    // Required, unlike its siblings: an omitted allowlist is not a default
    // the proxy fills in but "any model" — the opposite of the bounded
    // per-slot access this pool exists to hand out.
    if (
      !Array.isArray(allowedModels) ||
      !allowedModels.length ||
      !allowedModels.every((m) => typeof m === 'string' && m.length > 0)
    )
      throw new Error(
        'modelProxy.allowedModels is required and must be a nonempty list',
      );
    if (
      maxRequests !== undefined &&
      (!Number.isInteger(maxRequests) || maxRequests < 1)
    )
      throw new Error('Invalid modelProxy.maxRequests');
    if (
      maxConcurrent !== undefined &&
      (!Number.isInteger(maxConcurrent) || maxConcurrent < 1)
    )
      throw new Error('Invalid modelProxy.maxConcurrent');
    if (
      idleTimeoutMs !== undefined &&
      (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 100)
    )
      throw new Error('Invalid modelProxy.idleTimeoutMs');
    if (
      ttlSeconds !== undefined &&
      (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0)
    )
      throw new Error('Invalid modelProxy.ttlSeconds');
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
    if (args[0] === 'create' && config.modelProxy) {
      for (const key of [
        'QWEN_EPHEMERAL_MODEL_PROXY_URL',
        'QWEN_EPHEMERAL_MODEL_PROXY_TOKEN',
        'OPENAI_BASE_URL',
        'OPENAI_API_KEY',
        'NO_PROXY',
        'no_proxy',
      ]) {
        if (options.env?.[key] !== undefined) env[key] = options.env[key];
      }
    }
    return execute(program, args, { ...options, env });
  };
  const startModelProxy = dependencies.startModelProxy || startSlotModelProxy;
  const slotProxies = new Map();
  async function closeSlotProxy(slot) {
    const proxy = slotProxies.get(slot);
    if (!proxy) return;
    proxy.revoke?.();
    await proxy.close();
    slotProxies.delete(slot);
  }
  async function inspectNetworkGateway(networkId) {
    const gateway = (
      await run('docker', [
        'network',
        'inspect',
        '--format',
        '{{(index .IPAM.Config 0).Gateway}}',
        networkId,
      ])
    ).trim();
    if (!isPrivateIpv4(gateway))
      throw new Error('Could not resolve private Docker bridge gateway IP');
    return gateway;
  }
  const wait = dependencies.sleep || sleep;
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
  const interruptibleWait = async (ms) => {
    let remaining = ms;
    while (!stopping && remaining > 0) {
      const chunk = Math.min(1000, remaining);
      await wait(chunk);
      remaining -= chunk;
    }
  };
  // Draining is a shutdown-only cost, so a five-second poll per slot is
  // cheap. Two consecutive idle observations keep a runner that is about to
  // receive a queued job from being killed in the gap between the check and
  // the stop.
  const drainPollMs = 5000;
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

  async function gh(args, input) {
    return run('gh', ['api', ...args, ...(input ? ['--input', '-'] : [])], {
      env: process.env,
      input: input && JSON.stringify(input),
    });
  }

  async function save(slot, state) {
    const path = slotPath(slot);
    const temp = `${path}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(state), { mode: 0o600 });
    await rename(temp, path);
  }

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
      // This naming scheme is spelled out in three places: here, the
      // identity-less sweep's `owned` filter, and the label-recovery matcher
      // below. They must agree — a registration one of them accepts and
      // another rejects is either leaked or deleted by guesswork — so change
      // all three together (or lift them into one predicate) rather than one.
      const validRunnerName = (value) =>
        value === runnerName(slot) ||
        (value.startsWith(`${runnerName(slot)}-`) &&
          /^[0-9a-f]{8}$/.test(value.slice(runnerName(slot).length + 1)));
      if (
        !name.startsWith(prefix) ||
        !/^[0-9a-f-]{36}$/.test(name.slice(prefix.length)) ||
        (state.runnerName !== undefined &&
          !validRunnerName(state.runnerName)) ||
        typeof state.uncertain !== 'boolean' ||
        (!state.uncertain &&
          (!Number.isSafeInteger(state.runnerId) || state.runnerId < 1)) ||
        (state.runnerId !== undefined &&
          (!Number.isSafeInteger(state.runnerId) || state.runnerId < 1))
      )
        throw new Error('Invalid slot state; manual reconciliation required');
      return state;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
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
    const inspect = async (args, id) => {
      try {
        return (await run('docker', [...args, id])).trim();
      } catch {
        return '';
      }
    };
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
        bare.startsWith(prefix) &&
        /^[0-9a-f-]{36}$/.test(bare.slice(prefix.length))
      );
    });
    if (identified.length !== 1)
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

  async function listRunners() {
    const output = await gh([
      '--paginate',
      '--jq',
      '.runners | @json',
      `/repos/${config.repo}/actions/runners?per_page=100`,
    ]);
    const pages = output.trim().split('\n').map(parseJson);
    if (
      !pages.every(
        (runners) =>
          Array.isArray(runners) &&
          runners.every(
            (runner) =>
              typeof runner?.name === 'string' &&
              Number.isSafeInteger(runner.id) &&
              runner.id > 0,
          ),
      )
    )
      throw new Error('Invalid GitHub runner list');
    return pages.flat();
  }

  async function pruneLogs() {
    const files = [];
    for (const entry of await readdir(logDir, { withFileTypes: true })) {
      if (
        !entry.isFile() ||
        !entry.name.replace(/^ecs-/, '').startsWith(`qwen-${config.poolId}-`) ||
        !/\.(log|tar)$/.test(entry.name)
      )
        continue;
      const path = join(logDir, entry.name);
      const info = await lstat(path);
      files.push({ path, size: info.size, time: info.mtimeMs });
    }
    files.sort((a, b) => b.time - a.time);
    let size = 0;
    for (const file of files) {
      size += file.size;
      if (file.time < Date.now() - 7 * 86400000 || size > 100 * 1024 * 1024)
        await rm(file.path, { force: true });
    }
  }

  async function cleanup(slot, state) {
    // Every teardown step below can throw, and a throw leaves the slot live
    // until a retry succeeds. Revoke the model bearer first so a failed
    // cleanup cannot keep serving the job's token; close() stays on the
    // confirmed path below, so replenishment still waits for real teardown.
    slotProxies.get(slot)?.revoke?.();
    const containers = await listContainers(slot);
    const networks = await listNetworks(slot);
    let orphanLabels = null;
    if ((containers.length || networks.length) && !state?.name) {
      orphanLabels = await collectIdentities(containers, networks);
      try {
        state = await recoverIdentity(slot, orphanLabels);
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
    let orphanSweepBlocked = false;
    if (!state?.name && orphanLabels) {
      // Sweep the registrations BEFORE removing the resources: a rejected
      // DELETE must stay reachable on the next cycle, and the leftover
      // pile is what keeps cleanup() running. After removal the slot has
      // neither state nor leftovers, so a post-removal sweep would never
      // retry a rejected deletion and would leak the registration.
      const prefix = `qwen-${config.poolId}-${slot}-`;
      const identifiable = (name) =>
        typeof name === 'string' &&
        name.replace(/^ecs-/, '').startsWith(prefix);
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
        const owned = (await listRunners()).filter(
          (runner) =>
            typeof runner.name === 'string' &&
            runner.status === 'offline' &&
            (runner.name === runnerName(slot) ||
              (runner.name.startsWith(`${runnerName(slot)}-`) &&
                /^[0-9a-f]{8}$/.test(
                  runner.name.slice(runnerName(slot).length + 1),
                ))),
        );
        for (const runner of owned) {
          if (!Number.isSafeInteger(runner.id) || runner.id < 1)
            throw new Error(
              'Ambiguous runner identity; manual reconciliation required',
            );
          await assertStillOwner();
          try {
            await gh([
              '-X',
              'DELETE',
              `/repos/${config.repo}/actions/runners/${runner.id}`,
            ]);
          } catch (error) {
            if (error.status === 404) continue;
            // Carry the status through the rewrap so a rate-limited sweep
            // picks the same backoff ladder as any other 403/429.
            const rejected = new Error(
              `Runner ${runner.id} deletion was rejected${
                error.status ? ` (HTTP ${error.status})` : ''
              }; retrying on the next cycle`,
              { cause: error },
            );
            rejected.status = error.status;
            throw rejected;
          }
        }
      }
    }
    // Reconcile the slot's GitHub registration. Both call sites below use
    // it; each site's comment explains its placement and what a thrown
    // refusal leaves behind to retry — see `resourceAnchoredIdentity`.
    const reconcileRegistration = async () => {
      const all = await listRunners();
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
      const runners = all.filter(matches);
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
      if (state.uncertain && !runners.length)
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
        await assertStillOwner();
        try {
          await gh([
            '-X',
            'DELETE',
            `/repos/${config.repo}/actions/runners/${runner.id}`,
          ]);
        } catch (error) {
          if (error.status === 404) continue;
          // GitHub rejects deletion while it still considers the runner busy.
          // Fail the cycle instead of dropping the identity: the retained slot
          // state — or, for a label-recovered identity, the retained resources
          // — comes back to this same check on the next cycle, instead of
          // orphaning a registration that blocks its own replacement. Carry
          // the status through the rewrap: the retry loop picks the
          // rate-limit ladder from it, and a 403/429 DELETE is exactly the
          // shape a rate-limit storm produces here.
          const rejected = new Error(
            `Runner ${runner.id} deletion was rejected${
              error.status ? ` (HTTP ${error.status})` : ''
            }; retrying on the next cycle`,
            { cause: error },
          );
          rejected.status = error.status;
          throw rejected;
        }
      }
    };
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
    // A label-recovered identity lives only in the resource labels, never in a
    // slot state file. Once the container and network are gone the next cycle
    // finds nothing to clean up and just replenishes the slot, leaking the
    // registration for good. Reconcile it while the resources still exist, so
    // a refusal or a rejected deletion leaves an anchor that keeps this slot
    // re-entering cleanup(). A state-anchored identity stays on the later
    // call site: deleting its registration before the container is stopped
    // would hit GitHub's "runner is busy" rejection for every watchdog kill.
    const resourceAnchoredIdentity =
      Boolean(state?.name) && !state.runnerName && !state.runnerId;
    if (resourceAnchoredIdentity) {
      for (const id of containers) await captureDiagnostics(id);
      try {
        await reconcileRegistration();
      } catch (error) {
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
        if (!networks.length) {
          await createNetwork(slot, state.name);
        }
        for (const id of containers) await removeContainer(id);
        if ((await listContainers(slot)).length)
          throw new Error('Container cleanup failed');
        throw error;
      }
    }
    for (const id of containers) {
      if (!resourceAnchoredIdentity) await captureDiagnostics(id);
      await removeContainer(id);
    }
    if ((await listContainers(slot)).length)
      throw new Error('Container cleanup failed');
    await closeSlotProxy(slot);
    for (const id of networks) {
      await assertStillOwner();
      await run('docker', ['network', 'rm', id]);
    }
    if ((await listNetworks(slot)).length)
      throw new Error('Network cleanup failed');
    if (orphanSweepBlocked)
      throw new Error(
        'Orphaned resources carry no unambiguous slot identity; manual reconciliation required',
      );
    if (state?.name && !resourceAnchoredIdentity) await reconcileRegistration();
    await assertStillOwner();
    await rm(slotPath(slot), { force: true });
    log(`slot ${slot}: cleaned`);
  }

  async function cycle(slot) {
    let earlyExit = false;
    await assertStillOwner();
    let state = await load(slot);
    if (
      state ||
      slotProxies.has(slot) ||
      (await listContainers(slot)).length ||
      (await listNetworks(slot)).length
    ) {
      await assertStillOwner();
      await cleanup(slot, state);
    }
    if (stopping) return;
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
    await assertStillOwner();
    state = {
      name: `ecs-qwen-${config.poolId}-${slot}-${randomUUID()}`,
      runnerName: uniqueRunnerName(slot),
      createdAt: new Date().toISOString(),
      uncertain: true,
    };
    await save(slot, state);
    await assertStillOwner();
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
      await assertStillOwner();
      // A rejected JIT request ends the cycle, but cleanup can fail as well —
      // during a rate-limit storm that is the expected second failure. The
      // escaped error is what the retry loop reads its backoff ladder from, so
      // a cleanup failure must not downgrade a rate-limited request to the
      // ordinary ladder.
      const rateLimited = error.status === 403 || error.status === 429;
      try {
        if (error.status >= 400 && error.status < 500 && error.status !== 408) {
          // The request was definitively rejected, so it created no runner, but a
          // registration left by an earlier failed cleanup still owns this display
          // name and would reject every retry. Reconcile it instead of dropping
          // the only state that can still delete it.
          await cleanup(slot, { ...state, uncertain: false });
        } else {
          await cleanup(slot, state);
        }
      } catch (cleanupError) {
        if (!rateLimited) throw cleanupError;
        log(
          `slot ${slot}: cleanup after a rate-limited JIT failure also failed (${cleanupError.message}); keeping the rate-limit backoff`,
        );
      }
      throw error;
    }
    try {
      await assertStillOwner();
      if (
        result?.runner?.name !== state.runnerName ||
        !Number.isSafeInteger(result.runner.id) ||
        result.runner.id < 1
      )
        throw new Error('Invalid JIT runner identity');
      state.runnerId = result.runner.id;
      state.uncertain = false;
      await save(slot, state);
      if (!result.encoded_jit_config)
        throw new Error('GitHub returned no JIT configuration');
      const networkId = await createNetwork(slot, state.name);
      if (!networkId) throw new Error('Docker returned no network ID');
      await assertStillOwner();
      state.networkId = networkId;
      await save(slot, state);
      await assertStillOwner();
      const env = {
        ...process.env,
        RUNNER_JIT_CONFIG: result.encoded_jit_config,
      };
      delete env.GH_TOKEN;
      delete env.GITHUB_TOKEN;
      let modelProxyArgs = [];
      if (config.modelProxy) {
        const bindHost =
          config.modelProxy.bindHost ||
          (await inspectNetworkGateway(networkId));
        const apiKey = (
          await readFile(config.modelProxy.upstreamApiKeyFile, 'utf8')
        ).trim();
        if (!apiKey)
          throw new Error('Model proxy upstream API key file is empty');
        const slotProxy = await startModelProxy({
          bindHost,
          clientHost: config.modelProxy.clientHost || bindHost,
          upstreamBaseUrl: config.modelProxy.upstreamBaseUrl,
          apiKey,
          allowedModels: config.modelProxy.allowedModels,
          maxRequests: config.modelProxy.maxRequests,
          maxConcurrent: config.modelProxy.maxConcurrent,
          idleTimeoutMs: config.modelProxy.idleTimeoutMs,
          ttlSeconds: config.modelProxy.ttlSeconds ?? config.ttlSeconds,
        });
        slotProxies.set(slot, slotProxy);
        const noProxyBase = config.proxy?.noProxy
          ? `${config.proxy.noProxy},127.0.0.1,localhost,${slotProxy.clientHost}`
          : `127.0.0.1,localhost,${slotProxy.clientHost}`;
        env.QWEN_EPHEMERAL_MODEL_PROXY_URL = slotProxy.baseUrl;
        env.QWEN_EPHEMERAL_MODEL_PROXY_TOKEN = slotProxy.token;
        env.OPENAI_BASE_URL = slotProxy.baseUrl;
        env.OPENAI_API_KEY = slotProxy.token;
        env.NO_PROXY = noProxyBase;
        env.no_proxy = noProxyBase;
        modelProxyArgs = [
          '--security-opt',
          'no-new-privileges:true',
          '--env',
          'QWEN_EPHEMERAL_MODEL_PROXY_URL',
          '--env',
          'QWEN_EPHEMERAL_MODEL_PROXY_TOKEN',
          '--env',
          'OPENAI_BASE_URL',
          '--env',
          'OPENAI_API_KEY',
          '--env',
          'NO_PROXY',
          '--env',
          'no_proxy',
        ];
      }
      const id = (
        await run(
          'docker',
          [
            'create',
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
            ...(config.proxy?.noProxy && !config.modelProxy
              ? ['--env', 'NO_PROXY']
              : []),
            ...modelProxyArgs,
            config.image,
          ],
          { env },
        )
      ).trim();
      await assertStillOwner();
      if (!id) throw new Error('Docker returned no container ID');
      if (remoteSsh && !DOCKER_CONTAINER_ID.test(id))
        throw new Error('Invalid container ID from remote Docker');
      state.containerId = id;
      await save(slot, state);
      if (!stopping) {
        await assertStillOwner();
        await run('docker', ['start', id]);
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
        // forces the shutdown. Cleanup keeps tolerating 404 after the
        // container is stopped — that is a retry of a resource already given
        // up, not this gate. Returns the refusal error, or undefined when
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
        try {
          while (Date.now() < stopAt) {
            await assertStillOwner();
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
              } catch {
                log(
                  `WATCHDOG ALERT slot ${slot}: runner health unconfirmed; container retained for inspection`,
                );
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
                // Do not hammer the API at the poll cadence when GitHub is
                // already rate-limiting this credential; reuse the same
                // backoff ladder as the rest of the manager.
                if (refusal.status === 403 || refusal.status === 429)
                  nextDrainCheck = Date.now() + backoffDelay(1, true);
              }
            }
            if (remoteSsh && Date.now() < stopAt) {
              await wait(1000);
            }
          }
        } finally {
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
    } finally {
      // A displaced manager must not clean up: the new owner takes over the
      // slot, so removing containers, networks or the registration here would
      // race the owner. Normal shutdown and error paths still clean up.
      if (!lostOwnership) {
        await assertStillOwner();
        await cleanup(slot, state);
      } else {
        await closeSlotProxy(slot).catch(() => {});
      }
    }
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
      if (isLiveToken(owner.trim())) {
        throw new Error('Could not acquire manager lock');
      }
      await rm(lockPath);
    } finally {
      await rmdir(reclaimPath);
    }
  }

  async function claimManagerLock() {
    const token = `${process.pid}:${randomUUID()}\n`;
    const tempPath = `${lockPath}.${process.pid}.${randomUUID()}`;
    await writeFile(tempPath, token, { flag: 'wx', mode: 0o600 });
    try {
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
      await rm(tempPath, { force: true });
    }
  }

  async function releaseToken(token) {
    try {
      const current = await readFile(lockPath, 'utf8');
      if (current === token) await rm(lockPath, { force: true });
    } catch {
      // Lock file already gone.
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

  async function start() {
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
      const states = (await readdir(stateDir))
        .map((name) => name.match(/^slot-(\d+)\.json$/)?.[1])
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
      if (
        [...slots, ...states, ...networkSlots].some(
          (slot) =>
            !/^\d+$/.test(slot) ||
            Number(slot) < 1 ||
            Number(slot) > config.slots,
        )
      ) {
        throw new Error(
          'Pool contains resources outside configured slots; reconcile before starting',
        );
      }
      // A failed slot must not clear the ownership check while sibling slots
      // are still returning from GitHub or Docker.
      const results = await Promise.allSettled(
        Array.from({ length: config.slots }, async (_, i) => {
          const slot = i + 1;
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
                await interruptibleWait(60000);
              }
            } catch (error) {
              // Ownership loss is fatal, not a retryable slot failure: let it
              // escape so start() rejects and the supervisor sees it.
              if (error.ownershipLost) throw error;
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
              const isRateLimited =
                error.status === 403 || error.status === 429;
              const delay = backoffDelay(consecutiveFailures, isRateLimited);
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
              await interruptibleWait(delay);
            }
          }
        }),
      );
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    } finally {
      await Promise.allSettled(
        [...slotProxies.keys()].map((slot) => closeSlotProxy(slot)),
      );
      await lock.release();
      lockToken = null;
    }
  }
  function stop() {
    stopping = true;
    const drainMs = (config.drainTimeoutSeconds ?? 0) * 1000;
    if (drainMs > 0)
      log(
        `draining up to ${Math.round((drainMs + config.shutdownGraceSeconds * 1000) / 1000)}s for in-flight jobs`,
      );
    stopAt = Math.min(
      stopAt,
      Date.now() + drainMs + config.shutdownGraceSeconds * 1000,
    );
  }
  return { start, stop, cycle, cleanup };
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
