/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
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
  slotUsage?: {
    busy: number;
    idle: number;
    failed: number;
    unknown: number;
    draining: number;
  };
}

function parseReport(body: Record<string, unknown>) {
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
    !/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(repo) ||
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
  if (usage) {
    const { busy, idle, failed, unknown, draining } = usage;
    resources.slotUsage = { busy, idle, failed, unknown, draining };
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
    for (const [id, report] of this.#reports) {
      if (report.expiresAt <= now) this.#reports.delete(id);
    }
  }

  #current(node: AuthenticatedWorkerNode, now = this.#clock()) {
    const current = this.#reports.get(key(node));
    return current && current.expiresAt > now ? current : undefined;
  }

  report(node: AuthenticatedWorkerNode, body: Record<string, unknown>) {
    const report = parseReport(body);
    const { repo, poolId, labels } = report.runner;
    const policy = JSON.stringify([
      node.actorId,
      repo.toLowerCase(),
      poolId.toLowerCase(),
      [...labels].sort(),
      report.resources.slots,
    ]);
    const now = this.#clock();
    const previous = this.#current(node, now);
    const revision =
      previous?.policy === policy ? previous.revision : randomUUID();
    const grant = this.store.runnerGrant(node.tenantId, node.nodeId);
    if (grant && grant !== policy)
      this.store.setRunnerGrant(node.tenantId, node.nodeId, undefined);
    this.#reports.set(key(node), {
      report,
      revision,
      policy,
      expiresAt: now + 30_000,
    });
    return { enabled: grant === policy };
  }

  describe(node: AuthenticatedWorkerNode) {
    const now = this.#clock();
    const current = this.#current(node, now);
    const enabled = !!this.store.runnerGrant(node.tenantId, node.nodeId);
    if (!current) return enabled ? { enabled } : undefined;
    return {
      enabled,
      revision: current.revision,
      report: current.report,
      remainingMs: Math.min(30_000, current.expiresAt - now),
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
      const { repo, poolId } = current.report.runner;
      if (
        !this.store.setRunnerGrant(node.tenantId, node.nodeId, {
          policy: current.policy,
          poolKey: `${repo}/${poolId}`.toLowerCase(),
        })
      ) {
        throw new GatewayError(
          409,
          'runner_pool_unavailable',
          'Runner pool unavailable. First enable permanently binds this node to its repository/pool ID, even after revocation; to replace it or switch pools, use a new pairing and a new pool ID.',
        );
      }
    } else {
      this.store.setRunnerGrant(node.tenantId, node.nodeId);
    }
    return { enabled };
  }
}
