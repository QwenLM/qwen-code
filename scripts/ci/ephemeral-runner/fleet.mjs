import { realpathSync } from 'node:fs';
import { mkdir, readFile, statfs } from 'node:fs/promises';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createManager } from './manager.mjs';

const interval = 10_000;
const timeout = 5_000;
const probeTimeout = 8_000;

function raceAbort(value, signal) {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ??
        new DOMException('The operation was aborted', 'AbortError'),
    );
  }
  return new Promise((resolve, reject) => {
    const onAbort = () =>
      reject(
        signal.reason ??
          new DOMException('The operation was aborted', 'AbortError'),
      );
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(value).then(
      (result) => {
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function encodeReport(report) {
  const { resources } = report;
  const runners = resources.busyRunners;
  if (!runners) return JSON.stringify(report);
  // Keep optional observations inside the existing 8 KiB heartbeat limit.
  resources.busyRunners = runners.map(({ slot, runnerId, validMs }) => ({
    slot,
    runnerId,
    validMs,
  }));
  let room = 8192 - Buffer.byteLength(JSON.stringify(report));
  if (room < 0) delete resources.busyRunners;
  else
    for (const [index, { job }] of runners.entries()) {
      if (!job) continue;
      const bytes = Buffer.byteLength(JSON.stringify(job)) + ',"job":'.length;
      if (bytes > room) continue;
      resources.busyRunners[index].job = job;
      room -= bytes;
    }
  return JSON.stringify(report);
}

function validProbe(value) {
  if (!Array.isArray(value) || value.length < 2) return false;
  const [disk, memory] = value;
  return (
    !!disk &&
    typeof disk === 'object' &&
    Number.isFinite(disk.bavail) &&
    disk.bavail >= 0 &&
    Number.isFinite(disk.bsize) &&
    disk.bsize > 0 &&
    Number.isFinite(disk.blocks) &&
    disk.blocks >= 0 &&
    Number.isSafeInteger(disk.bavail * disk.bsize) &&
    typeof memory === 'string'
  );
}

function reportUrl({ version, serverUrl, nodeId, deviceToken }) {
  const url = URL.parse(serverUrl);
  if (
    version !== 1 ||
    typeof nodeId !== 'string' ||
    !nodeId.trim() ||
    typeof deviceToken !== 'string' ||
    !/^\S+$/.test(deviceToken) ||
    !url ||
    url.username ||
    url.password ||
    /[?#]/.test(serverUrl) ||
    (url.protocol !== 'https:' &&
      !(
        url.protocol === 'http:' &&
        (url.hostname === 'localhost' ||
          url.hostname === '[::1]' ||
          /^127\.\d+\.\d+\.\d+$/.test(url.hostname))
      ))
  ) {
    throw new Error('Invalid paired worker configuration or insecure URL');
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1/worker/v1/runner-report`;
  return url;
}

export async function runFleet(
  config,
  worker,
  signal,
  {
    request = fetch,
    makeManager = createManager,
    wait = sleep,
    probe,
    probeTimeoutMs = probeTimeout,
    requestTimeoutMs,
    statfs: diskStats = statfs,
    reportTimeout = timeout,
  } = {},
) {
  const requestTimeout = requestTimeoutMs ?? reportTimeout;
  const url = reportUrl(worker);
  const { repo, poolId, labels, slots, stateDir } = config;
  const readProbes =
    probe ??
    (() =>
      Promise.all([
        diskStats(stateDir),
        readFile('/proc/meminfo', 'utf8').catch(() => ''),
      ]));
  if (config.dockerHost !== undefined)
    throw new Error('Fleet requires local Docker');
  const quota = {};
  let wake = new AbortController();
  const newManager = () =>
    makeManager(config, {
      fleetNodeId: worker.nodeId,
      quota,
      observeSlots: true,
      onJobsReady: () => wake.abort(),
    });
  let manager = newManager();
  let previousCpu;
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  let state = 'draining';
  let cleanupFailed = false;
  let completion;
  let lease;
  // A stopped manager can resolve even when its final slot cleanup failed.
  // Verify under the pool lock before advertising stopped or accepting grants.
  async function reconcile() {
    let stopped = false;
    const stopCleanup = () => {
      if (stopped || state === 'stopped') return;
      stopped = true;
      manager.stop();
    };
    signal.addEventListener('abort', stopCleanup, { once: true });
    if (signal.aborted) stopCleanup();
    try {
      await manager.start({ cleanupOnly: true });
      state = 'stopped';
      cleanupFailed = false;
    } catch (error) {
      if (error?.retryAt ?? error?.cause?.retryAt) {
        console.error(
          'fleet: cleanup deferred by budget cooldown',
          error.message,
        );
      } else {
        cleanupFailed = true;
        console.error(
          'fleet: cleanup failed; remaining in drain',
          error.message,
        );
      }
      manager = newManager();
    } finally {
      signal.removeEventListener('abort', stopCleanup);
      completion = undefined;
    }
  }
  function drain() {
    clearTimeout(lease);
    if (state !== 'running') return;
    state = 'draining';
    manager.stop();
  }
  signal.addEventListener('abort', drain, { once: true });
  try {
    while (!signal.aborted) {
      if (state === 'draining' && !completion) await reconcile();
      if (signal.aborted) break;
      // The wait can consume most of the previous lease; re-arm before the
      // probe so the bounded probe and request still fit inside it.
      if (state === 'running') {
        clearTimeout(lease);
        lease = setTimeout(drain, interval + timeout);
      }
      const started = performance.now();
      const reported = state;
      let reportBy = Infinity;
      let enabled = false;
      let status;
      let reportFailure;
      let requestDeadline;
      try {
        const probeController = new AbortController();
        const probeTimer = setTimeout(
          () =>
            probeController.abort(
              new DOMException('probe timeout', 'TimeoutError'),
            ),
          probeTimeoutMs,
        );
        const probeSignal = AbortSignal.any([signal, probeController.signal]);
        let probed;
        try {
          probed = await raceAbort(
            Promise.resolve().then(readProbes),
            probeSignal,
          );
          if (!validProbe(probed)) throw new Error('Invalid local probe');
        } catch (error) {
          if (!signal.aborted)
            reportFailure = probeSignal.aborted
              ? 'probe timeout'
              : error?.code
                ? `disk check failed (${error.code})`
                : 'probe failed';
          throw error;
        } finally {
          clearTimeout(probeTimer);
        }
        const [{ bavail, bsize, blocks }, memory] = probed;
        const memoryBytes = os.totalmem();
        const available =
          Number(memory.match(/^MemAvailable:\s+(\d+) kB/m)?.[1]) * 1024;
        const diskBytes = blocks * bsize;
        const processors = os.cpus();
        const cpu = { count: processors.length, total: 0, idle: 0 };
        for (const { times } of processors) {
          cpu.total +=
            times.user + times.nice + times.sys + times.idle + times.irq;
          cpu.idle += times.idle;
        }
        const elapsed = cpu.total - previousCpu?.total;
        const idle = cpu.idle - previousCpu?.idle;
        const cpuUsagePercent =
          previousCpu?.count === cpu.count &&
          elapsed > 0 &&
          idle >= 0 &&
          idle <= elapsed
            ? Math.round(1000 * (1 - idle / elapsed)) / 10
            : undefined;
        previousCpu = cpu;
        const now = Date.now();
        const { busyRunners, ...slotUsage } =
          reported === 'stopped'
            ? { busy: 0, idle: slots, failed: 0, unknown: 0, draining: 0 }
            : {
                busy: 0,
                idle: 0,
                failed: 0,
                unknown: slots,
                ...manager.slotUsage?.(),
                draining: reported === 'draining' ? slots : 0,
              };
        if (busyRunners?.length) {
          // Renew the whole list before its oldest sample expires. Never
          // chase a stalled probe faster than the five-second probe cadence.
          const earliest = Math.min(...busyRunners.map((r) => r.validMs));
          reportBy = now + Math.max(5000, earliest - 1000);
          const monotonicNow = performance.now();
          if (quota.nextJobScan > monotonicNow && reported === 'running')
            reportBy = Math.min(
              reportBy,
              Date.now() + (quota.nextJobScan - monotonicNow),
            );
        }
        const budget = {
          ...(quota.resetAt > now && {
            remaining: quota.left,
            windowMs: quota.resetAt - now,
            reset: quota.resetSynthetic !== true,
          }),
          ...(quota.until > now && { cooldownMs: quota.until - now }),
          ...(cleanupFailed && { cleanupFailed }),
        };
        requestDeadline = AbortSignal.any([
          signal,
          AbortSignal.timeout(requestTimeout),
        ]);
        requestDeadline.throwIfAborted();
        const response = await request(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${worker.deviceToken}`,
            'Content-Type': 'application/json',
          },
          redirect: 'error',
          signal: requestDeadline,
          body: encodeReport({
            sampledAt: now,
            resources: {
              cpuCount: cpu.count || os.availableParallelism(),
              cpuUsagePercent,
              memoryBytes,
              ...(available <= memoryBytes && {
                availableMemoryBytes: available,
                usedMemoryBytes: memoryBytes - available,
              }),
              ...(Number.isSafeInteger(diskBytes) &&
                diskBytes > 0 &&
                diskBytes >= bavail * bsize && { diskBytes }),
              slotUsage,
              busyRunners: busyRunners?.length ? busyRunners : undefined,
              budget: Object.keys(budget).length ? budget : undefined,
              freeDiskBytes: bavail * bsize,
              slots,
            },
            runner: { repo, poolId, labels, state: reported },
          }),
        });
        if (!response.ok) {
          status = response.status;
          void response.body?.cancel().catch(() => {});
          throw new Error();
        }
        const reply = await response.json();
        if (typeof reply?.enabled !== 'boolean') throw new Error();
        enabled = reply.enabled;
      } catch {
        if (!signal.aborted) {
          const reason =
            reportFailure ??
            (status
              ? `HTTP ${status}`
              : requestDeadline?.aborted
                ? 'timeout'
                : 'transport or invalid response');
          console.error(`fleet: report failed (${reason}); disabling runners`);
        }
      }
      if (!enabled || requestDeadline?.aborted) drain();
      else if (reported === 'stopped' && state === 'stopped') {
        state = 'running';
        completion = manager
          .start()
          .catch((error) => {
            console.error('fleet: manager failed', error.message);
          })
          .finally(() => {
            clearTimeout(lease);
            state = 'draining';
            manager = newManager();
            return reconcile();
          });
      }
      // Expire independently of a stuck disk check or transport. A report
      // started during drain cannot grant a new manager permission to run.
      if (state === 'running') {
        clearTimeout(lease);
        lease = setTimeout(drain, interval + timeout);
      }
      if (signal.aborted) break;
      // A scan can finish during the POST. Only interrupt the sleep so
      // reports stay serialized and the current grant is always processed.
      const waitSignal = AbortSignal.any([signal, wake.signal]);
      const delay = Math.max(
        1,
        Math.min(
          interval - (performance.now() - started),
          reportBy - Date.now(),
        ),
      );
      await wait(delay, undefined, { signal: waitSignal }).catch((error) => {
        if (!waitSignal.aborted) throw error;
      });
      wake = new AbortController();
    }
  } finally {
    signal.removeEventListener('abort', drain);
    drain();
    await completion;
    // The reporting loop can no longer retry a failed reconciliation.
    if (state === 'draining') {
      if (signal.aborted) manager.stop();
      await manager.start({ cleanupOnly: true });
    }
  }
}

async function readConfig(path) {
  const contents = await readFile(path, 'utf8');
  try {
    return JSON.parse(contents);
  } catch {
    throw new Error(`Invalid JSON in ${path}`);
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  try {
    if (process.argv.length !== 4 || !process.env.GH_TOKEN?.trim()) {
      console.error(
        'Requires GH_TOKEN. Usage: node fleet.mjs CONFIG WORKER_CONFIG',
      );
      process.exitCode = 1;
    } else {
      await runFleet(
        await readConfig(process.argv[2]),
        await readConfig(process.argv[3]),
        shutdown.signal,
      );
    }
  } catch (error) {
    console.error(
      shutdown.signal.aborted
        ? 'fleet: shutdown cleanup failed:'
        : 'fleet: startup failed:',
      error.message,
    );
    process.exitCode = 1;
  }
}
