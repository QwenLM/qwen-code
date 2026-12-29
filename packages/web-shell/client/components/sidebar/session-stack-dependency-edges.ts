/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  isStackDelivery,
  type StackDependencyEdge,
} from './session-stack-dependencies';

type PrRef = Pick<DaemonSessionPrInfo, 'url' | 'number'>;
type Delivery = DaemonSessionPrInfo & { dependsOnPrs?: readonly PrRef[] };

const DECLARATION_URL =
  /^https:\/\/[\w.-]+(?::\d+)?\/[\w.-]+\/[\w.-]+\/pull\/([1-9]\d*)$/;
const BINDING_PATH =
  /^\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)(?:\/|\.(?:diff|patch)$|$)/i;

function isValidHostname(hostname: string): boolean {
  return (
    hostname.length <= 253 &&
    hostname
      .split('.')
      .every(
        (label) =>
          label.length > 0 &&
          label.length <= 63 &&
          /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label),
      )
  );
}

function isPrRef(value: unknown): value is PrRef {
  if (typeof value !== 'object' || value === null) return false;
  const keys = Object.keys(value);
  const candidate = value as { number?: unknown; url?: unknown };
  return (
    keys.length === 2 &&
    keys.includes('number') &&
    keys.includes('url') &&
    typeof candidate.number === 'number' &&
    typeof candidate.url === 'string'
  );
}

function exactKey(pr: PrRef): string | undefined {
  if (typeof pr?.url !== 'string' || pr.url.length > 2048) return undefined;
  const match = DECLARATION_URL.exec(pr.url);
  if (!match) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(pr.url);
  } catch {
    return undefined;
  }
  if (parsed.href !== pr.url || !isValidHostname(parsed.hostname))
    return undefined;
  const number = Number(match[1]);
  if (!Number.isSafeInteger(number) || number !== pr.number) return undefined;
  return pr.url.toLowerCase();
}

function bindingKey(pr: PrRef): string | undefined {
  if (typeof pr?.url !== 'string') return undefined;
  let parsed: URL;
  try {
    parsed = new URL(pr.url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    return undefined;
  const match = BINDING_PATH.exec(parsed.pathname);
  if (!match || Number(match[3]) !== pr.number) return undefined;
  return `https://${parsed.host}/${match[1]}/${match[2]}/pull/${match[3]}`.toLowerCase();
}

function repository(pr: PrRef): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(pr.url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    return undefined;
  const path = parsed.pathname.replace(/\/+$/, '');
  const match =
    /^\/([\w.-]+)\/([\w.-]+)\/pull\/\d+(?:\/(?:files|commits))?$/i.exec(path);
  if (!match) return undefined;
  return `${parsed.host.toLowerCase()}/${match[1]}/${match[2]}`.toLowerCase();
}

export function assembleStackDependencyEdges(
  sessions: readonly DaemonSessionSummary[],
  target: DaemonSessionSummary,
): StackDependencyEdge[] {
  const rawIds = Array.isArray(target.dependsOnSessionIds)
    ? target.dependsOnSessionIds
    : [];
  const ids = new Set(
    rawIds.filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    ),
  );
  ids.delete(target.sessionId);
  const targets: Delivery[] = (target.prs ?? []).filter(isStackDelivery);
  const refs = new Map<string, PrRef>();
  for (const pr of targets) {
    if (
      !Array.isArray(pr.dependsOnPrs) ||
      pr.dependsOnPrs.length !== 1 ||
      (pr.source !== 'create' && pr.source !== 'worktree')
    )
      continue;
    const own = exactKey(pr);
    const ref = pr.dependsOnPrs[0];
    if (!isPrRef(ref)) continue;
    const key = exactKey(ref);
    if (own && key && key !== own) refs.set(key, ref);
  }
  if (!ids.size && !refs.size) return [];

  const workspacesById = new Map<string, string | undefined>();
  const reusedIds = new Set<string>();
  for (const row of sessions) {
    if (!workspacesById.has(row.sessionId)) {
      workspacesById.set(row.sessionId, row.workspaceCwd);
    } else if (workspacesById.get(row.sessionId) !== row.workspaceCwd) {
      reusedIds.add(row.sessionId);
    }
  }
  const navigationId = (id: string): string =>
    id === target.sessionId || reusedIds.has(id) ? '' : id;

  const byId = new Map<string, DaemonSessionPrInfo[]>();
  const matches = new Map<string, { id: string; pr: DaemonSessionPrInfo }[]>();
  function indexDeliveries(id: string, deliveries: Delivery[]) {
    if (ids.has(id)) byId.set(id, byId.has(id) ? [] : deliveries);
    if (!refs.size) return;
    for (const pr of deliveries) {
      const key = bindingKey(pr);
      if (!key || !refs.has(key)) continue;
      const owners = matches.get(key) ?? [];
      owners.push({ id, pr });
      matches.set(key, owners);
    }
  }

  if (target.workspaceCwd) {
    indexDeliveries(target.sessionId, targets);
    for (const row of sessions) {
      if (
        row.workspaceCwd !== target.workspaceCwd ||
        row.sessionId === target.sessionId
      )
        continue;
      indexDeliveries(row.sessionId, (row.prs ?? []).filter(isStackDelivery));
    }
  }

  const edges: StackDependencyEdge[] = [];
  for (const [key, upstreamPrRef] of refs) {
    const owners = matches.get(key) ?? [];
    const first = owners[0];
    const upstreamSessionId =
      first && owners.every(({ id }) => id === first.id) ? first.id : '';
    ids.delete(upstreamSessionId);
    const candidates = owners.map(({ pr }) => pr);
    if (
      upstreamSessionId &&
      candidates.every((pr) => pr.state === first?.pr.state)
    ) {
      candidates.length = 1;
    }
    edges.push({
      upstreamSessionId: navigationId(upstreamSessionId),
      upstreamPrRef,
      candidates,
    });
  }
  for (const upstreamSessionId of ids) {
    let candidates = byId.get(upstreamSessionId) ?? [];
    if (candidates.length === 1) {
      const repo = repository(candidates[0]!);
      if (!repo || targets.some((pr) => repository(pr) !== repo))
        candidates = [];
    }
    edges.push({
      upstreamSessionId: navigationId(upstreamSessionId),
      candidates,
    });
  }
  return edges;
}
