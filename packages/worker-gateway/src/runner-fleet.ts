/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { GatewayError } from './errors.js';
import type { SqliteGatewayStore } from './store.js';
import type { AuthenticatedWorkerNode } from './types.js';

interface WorkerResources {
  cpuCount: number;
  memoryBytes: number;
  freeDiskBytes: number;
  slots: number;
  cpuUsagePercent?: number;
  availableMemoryBytes?: number;
  usedMemoryBytes?: number;
  diskBytes?: number;
  storage?: {
    mode: 'observe' | 'soft' | 'hard';
    quota: 'unknown' | 'unsupported' | 'configured';
    risk:
      | 'none'
      | 'reserve'
      | 'budget'
      | 'quota'
      | 'cleanup'
      | 'sampling'
      | 'unknown';
    driver?: string;
    filesystem?: string;
    freeBytes?: number;
    freeInodes?: number;
    peakBytes?: number;
    peakInodes?: number;
    bytes?: number;
    inodes?: number;
  };
  busyRunners?: Array<{
    slot: number;
    runnerId: number;
    validMs: number;
    job?: {
      id: number;
      runId: number;
      name: string;
      pr?: number;
      branch?: string;
      elapsedMs?: number;
      validMs: number;
    };
  }>;
  budget?: {
    remaining?: number;
    windowMs?: number;
    reset?: boolean;
    cooldownMs?: number;
    cleanupFailed?: boolean;
    pendingCleanup?: number;
    cleanupIssue?: 'identity' | 'access' | 'timeout' | 'local' | 'remote';
  };
  slotUsage?: {
    busy: number;
    idle: number;
    failed: number;
    unknown: number;
    draining: number;
  };
}

function parseReport(body: Record<string, unknown>, now: number) {
  const r = body['resources'] as Partial<WorkerResources> | undefined;
  const runner = body['runner'] as Record<string, unknown> | undefined;
  const repo = runner?.['repo'];
  const poolId = runner?.['poolId'];
  const labels = runner?.['labels'];
  const state = runner?.['state'];
  const integer = (value: unknown, min = 1): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
  if (
    !integer(r?.cpuCount) ||
    !integer(r.memoryBytes) ||
    !integer(r.freeDiskBytes, 0) ||
    !integer(r.slots) ||
    r.slots > 64 ||
    typeof repo !== 'string' ||
    !/^(?!\.{1,2}\/)[\w.-]{1,100}\/(?!\.{1,2}$)[\w.-]{1,100}$/.test(repo) ||
    typeof poolId !== 'string' ||
    !/^[a-zA-Z0-9][\w.-]{0,39}$/.test(poolId) ||
    !Array.isArray(labels) ||
    !labels.length ||
    labels.length > 100 ||
    !labels.every(
      (label) => typeof label === 'string' && /^[\w-]{1,63}$/.test(label),
    ) ||
    (state !== 'running' && state !== 'draining' && state !== 'stopped')
  ) {
    throw new GatewayError(
      400,
      'invalid_runner_report',
      'Invalid runner report.',
    );
  }
  const { cpuCount, memoryBytes, freeDiskBytes, slots } = r;
  const {
    cpuUsagePercent,
    usedMemoryBytes,
    availableMemoryBytes,
    diskBytes,
    slotUsage: usage,
  } = r;
  if (
    (cpuUsagePercent !== undefined &&
      (!Number.isFinite(cpuUsagePercent) ||
        cpuUsagePercent < 0 ||
        cpuUsagePercent > 100)) ||
    (diskBytes !== undefined &&
      (!integer(diskBytes) || diskBytes < freeDiskBytes)) ||
    (usedMemoryBytes !== undefined &&
      (!integer(usedMemoryBytes, 0) || usedMemoryBytes > memoryBytes)) ||
    (availableMemoryBytes !== undefined &&
      (!integer(availableMemoryBytes, 0) ||
        availableMemoryBytes > memoryBytes)) ||
    (usedMemoryBytes !== undefined &&
      availableMemoryBytes !== undefined &&
      usedMemoryBytes + availableMemoryBytes !== memoryBytes) ||
    (usage !== undefined &&
      (!usage ||
        !integer(usage.busy, 0) ||
        !integer(usage.idle, 0) ||
        !integer(usage.failed, 0) ||
        !integer(usage.unknown, 0) ||
        usage.busy + usage.idle + usage.failed + usage.unknown !== slots ||
        usage.draining !== (state === 'draining' ? slots : 0) ||
        (state === 'stopped' && usage.idle !== slots)))
  )
    throw new GatewayError(
      400,
      'invalid_runner_report',
      'Invalid resource measurements.',
    );
  const resources: WorkerResources = {
    cpuCount,
    memoryBytes,
    freeDiskBytes,
    slots,
    cpuUsagePercent,
    usedMemoryBytes,
    availableMemoryBytes,
    diskBytes,
  };
  if (r.storage !== undefined) {
    const {
      mode,
      quota,
      risk,
      driver,
      filesystem,
      freeBytes,
      freeInodes,
      peakBytes,
      peakInodes,
      bytes,
      inodes,
    } = r.storage ?? {};
    if (
      !['observe', 'soft', 'hard'].includes(mode) ||
      !['unknown', 'unsupported', 'configured'].includes(quota) ||
      (quota === 'configured' && mode !== 'hard') ||
      ![
        'none',
        'reserve',
        'budget',
        'quota',
        'cleanup',
        'sampling',
        'unknown',
      ].includes(risk) ||
      [driver, filesystem].some(
        (name) =>
          name !== undefined &&
          (typeof name !== 'string' || !/^[\w.-]{1,32}$/.test(name)),
      ) ||
      [freeBytes, freeInodes, peakBytes, peakInodes].some(
        (value) => value !== undefined && !integer(value, 0),
      ) ||
      (mode === 'observe'
        ? bytes !== undefined || inodes !== undefined
        : !integer(bytes) || (inodes !== undefined && !integer(inodes)))
    )
      throw new GatewayError(
        400,
        'invalid_runner_report',
        'Invalid storage measurements.',
      );
    resources.storage = {
      mode,
      quota,
      risk,
      driver,
      filesystem,
      freeBytes,
      freeInodes,
      peakBytes,
      peakInodes,
      bytes,
      inodes,
    };
  }
  if (usage) {
    const { busy, idle, failed, unknown, draining } = usage;
    resources.slotUsage = { busy, idle, failed, unknown, draining };
  }
  const { busyRunners, budget } = r;
  const sampledAt = body['sampledAt'];
  const delay = integer(sampledAt, 0) ? Math.max(0, now - sampledAt) : Infinity;
  if (
    Array.isArray(busyRunners) &&
    busyRunners.length === usage?.busy &&
    busyRunners.every(
      (item) =>
        integer(item?.slot) &&
        item.slot <= slots &&
        integer(item.runnerId) &&
        integer(item.validMs) &&
        item.validMs > delay &&
        item.validMs <= 12_000,
    ) &&
    new Set(busyRunners.map((item) => item.slot)).size === busyRunners.length &&
    new Set(busyRunners.map((item) => item.runnerId)).size ===
      busyRunners.length
  ) {
    const text = (value: unknown): value is string =>
      typeof value === 'string' &&
      value.length <= 160 &&
      !!value.trim() &&
      !/[\p{Cc}\p{Bidi_Control}]/u.test(value);
    resources.busyRunners = busyRunners.map(
      ({ slot, runnerId, validMs, job }) => {
        const sample = { slot, runnerId, validMs: validMs - delay };
        if (
          !job ||
          !integer(job.id) ||
          !integer(job.runId) ||
          !text(job.name) ||
          !integer(job.validMs) ||
          job.validMs <= delay ||
          job.validMs > 30_000
        )
          return sample;
        return {
          ...sample,
          job: {
            id: job.id,
            runId: job.runId,
            name: job.name,
            validMs: job.validMs - delay,
            ...(integer(job.pr) && { pr: job.pr }),
            ...(text(job.branch) && { branch: job.branch }),
            ...(integer(job.elapsedMs, 0) &&
              Number.isSafeInteger(job.elapsedMs + delay) && {
                elapsedMs: job.elapsedMs + delay,
              }),
          },
        };
      },
    );
  }
  if (budget && delay < 30_000) {
    const { remaining, windowMs, cooldownMs, reset, cleanupFailed } = budget;
    resources.budget = {
      ...(integer(remaining, 0) &&
        integer(windowMs) &&
        windowMs > delay && {
          remaining,
          windowMs: windowMs - delay,
          reset: reset === true,
        }),
      ...(integer(cooldownMs) &&
        cooldownMs > delay && { cooldownMs: cooldownMs - delay }),
      ...(state === 'draining' && cleanupFailed === true && { cleanupFailed }),
    };
    if (state !== 'stopped') {
      const { pendingCleanup, cleanupIssue } = budget;
      if (integer(pendingCleanup) && pendingCleanup <= 64)
        resources.budget.pendingCleanup = pendingCleanup;
      if (
        cleanupIssue &&
        ['identity', 'access', 'timeout', 'local', 'remote'].includes(
          cleanupIssue,
        )
      )
        resources.budget.cleanupIssue = cleanupIssue;
    }
  }
  return {
    resources,
    runner: { repo, poolId, labels: labels as string[], state },
  };
}

interface Snapshot {
  report: ReturnType<typeof parseReport>;
  revision: string;
  policy: string;
  expiresAt: number;
  expiresAtMono: number;
}

function poolKey({ repo, poolId }: Snapshot['report']['runner']) {
  return `${repo}/${poolId}`.toLowerCase();
}

function key(node: AuthenticatedWorkerNode) {
  return JSON.stringify([
    node.tenantId,
    node.actorId,
    node.nodeId,
    node.tokenGeneration,
  ]);
}

export class RunnerFleet {
  readonly #reports = new Map<string, Snapshot>();
  #lastNow: number | undefined;
  constructor(
    private readonly store: SqliteGatewayStore,
    private readonly now: () => number,
    private readonly monotonic: () => number = () => performance.now(),
  ) {}

  #clock() {
    const now = this.now();
    if (this.#lastNow !== undefined && now < this.#lastNow) {
      const rollback = this.#lastNow - now;
      for (const report of this.#reports.values()) report.expiresAt -= rollback;
    }
    this.#lastNow = now;
    return now;
  }

  sweep() {
    const now = this.#clock();
    const mono = this.monotonic();
    for (const [id, report] of this.#reports) {
      if (report.expiresAt <= now || report.expiresAtMono <= mono)
        this.#reports.delete(id);
    }
  }

  #current(
    node: AuthenticatedWorkerNode,
    now = this.#clock(),
    mono = this.monotonic(),
  ) {
    const current = this.#reports.get(key(node));
    return current && current.expiresAt > now && current.expiresAtMono > mono
      ? current
      : undefined;
  }

  report(node: AuthenticatedWorkerNode, body: Record<string, unknown>) {
    const now = this.#clock();
    const mono = this.monotonic();
    const report = parseReport(body, now);
    const { repo, poolId, labels } = report.runner;
    const policy = JSON.stringify([
      node.actorId,
      repo.toLowerCase(),
      poolId.toLowerCase(),
      [...labels].sort(),
      report.resources.slots,
    ]);
    const previous = this.#current(node, now, mono);
    const revision =
      previous?.policy === policy ? previous.revision : randomUUID();
    const grant = this.store.runnerGrant(node.tenantId, node.nodeId);
    if (grant && grant !== policy) {
      this.store.setRunnerGrant(node.tenantId, node.nodeId, undefined);
    } else if (
      grant === null &&
      report.runner.state === 'stopped' &&
      report.resources.storage?.risk !== 'cleanup'
    ) {
      this.store.releaseStoppedRunnerPool(
        node.tenantId,
        node.nodeId,
        poolKey(report.runner),
      );
    }
    this.#reports.set(key(node), {
      report,
      revision,
      policy,
      expiresAt: now + 30_000,
      expiresAtMono: mono + 30_000,
    });
    return { enabled: grant === policy };
  }

  describe(node: AuthenticatedWorkerNode) {
    const now = this.#clock();
    const mono = this.monotonic();
    const current = this.#current(node, now, mono);
    const enabled = !!this.store.runnerGrant(node.tenantId, node.nodeId);
    if (!current) return enabled ? { enabled } : undefined;
    const remainingMs = Math.max(
      1,
      Math.floor(
        Math.min(30_000, current.expiresAt - now, current.expiresAtMono - mono),
      ),
    );
    const age = 30_000 - remainingMs;
    for (const runner of current.report.resources.busyRunners ?? []) {
      if (runner.job && Math.min(runner.validMs, runner.job.validMs) <= age)
        delete runner.job;
    }
    return {
      enabled,
      revision: current.revision,
      report: current.report,
      remainingMs,
    };
  }

  update(node: AuthenticatedWorkerNode, body: Record<string, unknown>) {
    const enabled = body['enabled'];
    if (typeof enabled !== 'boolean')
      throw new GatewayError(
        400,
        'invalid_runner_state',
        'Expected enabled boolean.',
      );
    const current = this.#current(node);
    if (enabled && (!current || current.revision !== body['revision'])) {
      throw new GatewayError(
        409,
        'runner_changed',
        'Refresh the worker before enabling runners.',
      );
    }
    if (enabled && current) {
      if (
        !this.store.setRunnerGrant(node.tenantId, node.nodeId, {
          policy: current.policy,
          poolKey: poolKey(current.report.runner),
        })
      ) {
        throw new GatewayError(
          409,
          'runner_pool_unavailable',
          'Runner pool unavailable. Disable the original node and wait for it to report stopped with the original repository and pool ID before switching pools or replacing the node.',
        );
      }
    } else {
      this.store.setRunnerGrant(node.tenantId, node.nodeId);
    }
    return { enabled };
  }
}
