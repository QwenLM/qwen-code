/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { canonicalPrUrl } from '../../utils/pr-command';
import {
  isStackDelivery,
  type StackDependencyEdge,
} from './session-stack-dependencies';

type PrRef = Pick<DaemonSessionPrInfo, 'url' | 'number'>;
type Delivery = DaemonSessionPrInfo & { dependsOnPrs?: readonly PrRef[] };

function exactKey(pr: PrRef): string | undefined {
  if (typeof pr?.url !== 'string' || !/^https:\/\//i.test(pr.url))
    return undefined;
  const ref = canonicalPrUrl(pr.url);
  if (!ref || ref.number !== pr.number) return undefined;
  return ref.url.toLowerCase();
}

function bindingKey(pr: PrRef): string | undefined {
  if (typeof pr?.url !== 'string') return undefined;
  const ref = canonicalPrUrl(pr.url.toLowerCase());
  if (!ref || ref.number !== pr.number) return undefined;
  return ref.url.replace(/^http:/, 'https:').toLowerCase();
}

function repository(pr: PrRef): string | undefined {
  const ref = canonicalPrUrl(pr.url);
  if (!ref || ref.number !== pr.number) return undefined;
  const { host, pathname } = new URL(pr.url);
  const match =
    /^\/([\w.-]+\/[\w.-]+)\/pull\/\d+(?:\/(?:files|commits))?\/*$/.exec(
      pathname,
    );
  return match ? `${host}/${match[1]}`.toLowerCase() : undefined;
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
    const ref: PrRef = pr.dependsOnPrs[0];
    const key = exactKey(ref);
    if (
      own &&
      key &&
      key !== own &&
      pr.url.toLowerCase().replace(/\/+$/, '') === own &&
      ref.url.toLowerCase().replace(/\/+$/, '') === key
    ) {
      refs.set(key, ref);
    }
  }
  if (!ids.size && !refs.size) return [];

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
      upstreamSessionId:
        upstreamSessionId === target.sessionId ? '' : upstreamSessionId,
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
    edges.push({ upstreamSessionId, candidates });
  }
  return edges;
}
