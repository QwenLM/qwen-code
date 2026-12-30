/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonGitHubPrDecision,
  DaemonGitHubPullRequest,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { isDaemonSessionPrInfo } from '@qwen-code/sdk-protocol/session-pr';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { useI18n } from '../../i18n';
import { parseGitHubPrUrl } from '../pr-panel/pr-link';
import {
  deriveSessionStacks,
  exactDeclaredDependency,
  isDelivery,
  prBindingIdentity as bindingIdentity,
} from '../sidebar/session-stack';
import { deriveStackLifecycle } from '../sidebar/session-stack-lifecycle';
import styles from './GitHubPrDetailView.module.css';

function identity(pr: { number: number; url: string }) {
  if (typeof pr?.url !== 'string' || typeof pr?.number !== 'number') return;
  const parsed = parseGitHubPrUrl(pr.url);
  if (
    !parsed ||
    parsed.number !== pr.number ||
    !/^https:\/\//i.test(pr.url.trim()) ||
    pr.url.includes('\\')
  )
    return;
  if (parsed.host !== 'www.github.com') return parsed;
  return {
    ...parsed,
    host: 'github.com',
    repoSlug: `github.com/${parsed.owner}/${parsed.repo}`,
    url: `https://github.com/${parsed.owner}/${parsed.repo}/pull/${parsed.number}`,
  };
}

function normalizeRepoSelector(value: string) {
  const lower = value.toLowerCase();
  return lower.startsWith('www.github.com/')
    ? `github.com/${lower.slice('www.github.com/'.length)}`
    : lower;
}

function fullSha(value?: unknown) {
  return typeof value === 'string' &&
    /^[a-f0-9]{40}$/i.test(value) &&
    !/^0+$/.test(value)
    ? value.toLowerCase()
    : undefined;
}

function staleSha(value?: unknown) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed && /^[a-f0-9]{7,64}$/i.test(trimmed) && !/^0+$/.test(trimmed)
    ? trimmed.toLowerCase()
    : undefined;
}

function branchName(value?: unknown) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.replace(/^origin\//, '') : undefined;
}

function hasValidBindingShape(pr: DaemonSessionPrInfo) {
  const state: unknown = pr.state;
  return isDaemonSessionPrInfo(
    state === 'draft' ? { ...pr, state: 'open' } : pr,
  );
}

function isTrunkBranch(value?: string) {
  const branch = branchName(value);
  return branch === 'main' || branch === 'master' || branch === 'HEAD';
}

function staleAgainstCreationBase(
  up: { activity?: { headSha?: string } },
  target: DaemonSessionSummary,
) {
  const head = staleSha(up.activity?.headSha);
  const base = [
    target.worktree?.baseCommit,
    target.branch?.baseCommit,
    target.baseCommit,
  ]
    .map(staleSha)
    .find(Boolean);
  return Boolean(
    head &&
      base &&
      head !== base &&
      !head.startsWith(base) &&
      !base.startsWith(head),
  );
}

function isActiveBinding(state?: string) {
  return state === undefined || state === 'open' || state === 'draft';
}

type LayerPr = Pick<
  DaemonGitHubPullRequest,
  'state' | 'headRefName' | 'baseRefName'
>;

function normalizedBindingBranch(value: unknown) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed ? trimmed.replace(/^origin\//, '') : '';
}

function sameBindingActivity(
  first: DaemonSessionPrInfo['activity'],
  second: DaemonSessionPrInfo['activity'],
) {
  if (!first && !second) return true;
  if (!first || !second) return false;
  const firstSha =
    typeof first.headSha === 'string' ? first.headSha.trim().toLowerCase() : '';
  const secondSha =
    typeof second.headSha === 'string'
      ? second.headSha.trim().toLowerCase()
      : '';
  return (
    firstSha === secondSha &&
    first.checks === second.checks &&
    first.reviewDecision === second.reviewDecision &&
    first.mergeable === second.mergeable
  );
}

function declarationSnapshotKey(pr: DaemonSessionPrInfo) {
  return `${pr.source ?? ''}|${pr.dependsOnPrsUpdatedAt ?? ''}|${
    pr.dependsOnPrs === undefined ? '' : JSON.stringify(pr.dependsOnPrs)
  }`;
}

function bindingPreference(pr: DaemonSessionPrInfo): number {
  let score = 0;
  if (exactDeclaredDependency(pr)) score += 2;
  const identity = bindingIdentity(pr)?.url;
  if (
    identity &&
    typeof pr.url === 'string' &&
    identity === pr.url.trim().toLowerCase()
  ) {
    score += 1;
  }
  return score;
}

function sameBindingSnapshot(
  first: DaemonSessionPrInfo,
  second: DaemonSessionPrInfo,
) {
  const firstUrl = bindingIdentity(first)?.url ?? first.url;
  const secondUrl = bindingIdentity(second)?.url ?? second.url;
  return (
    firstUrl === secondUrl &&
    first.source === second.source &&
    declarationSnapshotKey(first) === declarationSnapshotKey(second) &&
    (first.state ?? 'open') === (second.state ?? 'open') &&
    normalizedBindingBranch(first.headRefName) ===
      normalizedBindingBranch(second.headRefName) &&
    normalizedBindingBranch(first.baseRefName) ===
      normalizedBindingBranch(second.baseRefName) &&
    sameBindingActivity(first.activity, second.activity)
  );
}

function resolveLayer(
  sessions: readonly DaemonSessionSummary[],
  url: string,
  pr: LayerPr,
  listedPrs: readonly DaemonGitHubPullRequest[],
  listedComplete: boolean | undefined,
) {
  if (pr.state !== 'open' && pr.state !== 'draft') return;
  if (listedComplete === false) return null;
  const deliveries = sessions.map((s) => ({
    ...s,
    prs: (Array.isArray(s.prs) ? s.prs : [])
      .filter((bound) => isDelivery(bound) && isActiveBinding(bound.state))
      .map((bound) => ({ ...bound })),
  }));
  const rawBindings = deliveries.flatMap((session) =>
    (session.prs ?? []).map((bound) => {
      const parsed = bindingIdentity(bound);
      return {
        session,
        bound,
        key: parsed?.url,
        slug: parsed?.repoSlug,
      };
    }),
  );
  const bindings: typeof rawBindings = [];
  const seenBindings = new Map<string, number>();
  const conflictingBindings = new Set<string>();
  for (const binding of rawBindings) {
    if (!binding.key) {
      bindings.push(binding);
      continue;
    }
    const key = `${binding.session.sessionId}\u0000${binding.key}`;
    const existingIndex = seenBindings.get(key);
    if (existingIndex !== undefined) {
      const existing = bindings[existingIndex]!;
      if (sameBindingSnapshot(existing.bound, binding.bound)) {
        if (
          bindingPreference(binding.bound) > bindingPreference(existing.bound)
        ) {
          bindings[existingIndex] = binding;
        }
        continue;
      }
      conflictingBindings.add(key);
      bindings.push(binding);
      continue;
    }
    seenBindings.set(key, bindings.length);
    bindings.push(binding);
  }
  const targets = bindings.filter((b) => b.key === url);
  if (!targets.length) return;
  if (targets.length !== 1) return null;
  const targetBinding = targets[0]!;
  const { session: target, bound: down } = targetBinding;
  const slug = targetBinding.slug;
  if (!slug) return null;
  const targetBindingKeys = new Set(
    bindings
      .filter((binding) => binding.session.sessionId === target.sessionId)
      .map((binding) => binding.key)
      .filter(Boolean),
  );
  const prHead = branchName(pr.headRefName);
  const prBase = branchName(pr.baseRefName);
  const downHead = branchName(down.headRefName);
  const downBase = branchName(down.baseRefName);
  const targetBranch =
    branchName(target.worktree?.branch) ?? branchName(target.branch?.name);
  const targetBaseBranch =
    branchName(target.worktree?.baseBranch) ??
    branchName(target.branch?.baseBranch);
  const exact =
    down.dependsOnPrs !== undefined || down.dependsOnPrsUpdatedAt !== undefined;
  let up: typeof down | undefined;
  let stale = false;
  if (exact) {
    const declared = exactDeclaredDependency(down);
    if (!declared || !hasValidBindingShape(down)) return null;
    const key = declared.refKey;
    const owners = bindings.filter((b) => b.key === key);
    if (owners.length !== 1) return null;
    up = owners[0]!.bound;
    if (!hasValidBindingShape(up)) return null;
    const visited = new Set<string>();
    const visiting = new Set<string>();
    const hasCycle = (current: string): boolean => {
      if (current === url) return true;
      if (visiting.has(current)) return true;
      if (visited.has(current)) return false;
      visiting.add(current);
      for (const binding of bindings) {
        if (binding.key !== current) continue;
        const refs = binding.bound.dependsOnPrs;
        if (refs === undefined) continue;
        if (!Array.isArray(refs) || refs.length !== 1) return true;
        const nextRef = refs[0];
        if (!nextRef || typeof nextRef !== 'object') return true;
        const next = bindingIdentity(nextRef);
        if (!next || hasCycle(next.url)) return true;
      }
      visiting.delete(current);
      visited.add(current);
      return false;
    };
    if (hasCycle(key)) return null;
    stale = Boolean(
      owners[0]!.session.sessionId !== target.sessionId &&
        targetBindingKeys.size === 1 &&
        staleAgainstCreationBase(up, target),
    );
  } else {
    // The shared stack parser expects canonical PR URLs. Normalize legacy
    // bindings only on these copies, never the caller's session objects.
    for (const { bound, key } of bindings) {
      if (key) bound.url = key;
    }
    const scopedTarget = { ...target, prs: [down] };
    const scopedDeliveries = deliveries.map((session) =>
      session.sessionId === target.sessionId ? scopedTarget : session,
    );
    const upstreams = deriveSessionStacks(scopedDeliveries).get(
      target.sessionId,
    )?.upstreamSessionIds;
    if (!upstreams?.length) return;
    if (upstreams.length !== 1) return null;
    const edge = deriveStackLifecycle(scopedDeliveries, scopedTarget);
    if (edge) {
      if (
        edge.dependencyOnly ||
        edge.upstream.sessionId !== upstreams[0] ||
        !edge.upstreamPr
      )
        return null;
      const edgeUpstream = edge.upstreamPr;
      const edgeHead = branchName(edgeUpstream.headRefName);
      const openSiblings = bindings.filter(
        ({ session, bound, slug: bindingSlug }) =>
          session.sessionId === edge.upstream.sessionId &&
          bindingSlug === slug &&
          branchName(bound.headRefName) === edgeHead &&
          bound.state !== 'merged' &&
          bound.state !== 'closed',
      );
      up = openSiblings.length === 1 ? openSiblings[0]!.bound : edgeUpstream;
      stale = staleAgainstCreationBase(up, target);
    } else {
      const targetPrs = scopedTarget.prs ?? [];
      const targetPr =
        [...targetPrs].reverse().find((bound) => bound.state === 'open') ??
        [...targetPrs].reverse()[0];
      if (targetPr !== down) return null;
      const candidates = bindings.filter(
        ({ session, bound, slug: bindingSlug }) => {
          const candidateHead = branchName(bound.headRefName);
          return (
            session.sessionId === upstreams[0] &&
            bindingSlug === slug &&
            bound.state !== 'merged' &&
            bound.state !== 'closed' &&
            Boolean(candidateHead) &&
            (candidateHead === prBase ||
              (branchName(bound.baseRefName) === prBase &&
                targetBranch === prHead &&
                targetBaseBranch === candidateHead))
          );
        },
      );
      if (candidates.length !== 1) return null;
      up = candidates[0]!.bound;
      stale = staleAgainstCreationBase(up, target);
    }
    const upHead = branchName(up?.headRefName);
    const upBase = branchName(up?.baseRefName);
    if (
      !upHead ||
      isTrunkBranch(upHead) ||
      !prHead ||
      !prBase ||
      downHead !== prHead ||
      downBase !== prBase ||
      (upHead !== prBase &&
        (upBase !== prBase ||
          targetBranch !== prHead ||
          targetBaseBranch !== upHead)) ||
      upBase === downHead
    )
      return null;
    const matches = bindings.filter(
      ({ bound }) =>
        branchName(bound.headRefName) === upHead &&
        bindingIdentity(bound)?.repoSlug === slug &&
        bound.state !== 'merged' &&
        bound.state !== 'closed',
    );
    if (matches.length !== 1 || matches[0]!.bound !== up) return null;
  }
  const upBinding = bindings.find(({ bound }) => bound === up);
  if (
    upBinding?.key &&
    conflictingBindings.has(
      `${upBinding.session.sessionId}\u0000${upBinding.key}`,
    )
  )
    return null;
  const upHead = branchName(up.headRefName);
  if (
    !isActiveBinding(up.state) ||
    !isActiveBinding(down.state) ||
    up.number === down.number ||
    bindingIdentity(up)?.repoSlug !== slug ||
    (downHead && prHead && downHead !== prHead) ||
    (downBase && prBase && downBase !== prBase)
  )
    return null;
  const listed = listedPrs.filter((p) => bindingIdentity(p)?.repoSlug === slug);
  const listedCompleteForSlug =
    listedComplete === true && listedPrs.length > 0 && listed.length === 0
      ? undefined
      : listedComplete;
  if (
    listedCompleteForSlug === true &&
    !listed.some((p) => p.number === down.number)
  )
    return null;
  const downstream = listed.find((p) => p.number === down.number);
  if (
    downstream &&
    (downstream.state === 'closed' ||
      downstream.state === 'merged' ||
      (downHead && branchName(downstream.headRefName) !== downHead) ||
      (downBase &&
        downstream.baseRefName &&
        branchName(downstream.baseRefName) !== downBase))
  )
    return null;
  const upstream = listed.find((p) => p.number === up.number);
  if (listedCompleteForSlug === true && !upstream) return null;
  if (
    upstream &&
    (upstream.state === 'merged' ||
      upstream.state === 'closed' ||
      (upHead && branchName(upstream.headRefName) !== upHead) ||
      (!exact &&
        upHead !== prBase &&
        branchName(upstream.baseRefName) !== prBase))
  )
    return null;
  if (
    !exact &&
    listed.some(
      (p) =>
        p.number !== up.number &&
        branchName(p.headRefName) === upHead &&
        (p.state === 'open' || p.state === 'draft'),
    )
  )
    return null;
  const base = fullSha(up.activity?.headSha);
  const observedBase = fullSha(upstream?.headSha);
  const head = fullSha(down.activity?.headSha);
  const observedHead = fullSha(downstream?.headSha);
  return {
    number: up.number,
    base,
    head,
    stale:
      stale ||
      (base && observedBase && base !== observedBase) ||
      (head && observedHead && head !== observedHead),
  };
}

export function PrDiffLinks({
  pr,
  repo,
  workspaceCwd,
  sessions,
  listedPrs = [],
  listedPrsComplete,
  decision,
  filesHead,
}: {
  pr: DaemonGitHubPullRequest;
  repo?: string;
  workspaceCwd: string;
  sessions?: readonly DaemonSessionSummary[];
  listedPrs?: readonly DaemonGitHubPullRequest[];
  listedPrsComplete?: boolean;
  decision: DaemonGitHubPrDecision | null;
  filesHead?: string;
}) {
  const { t } = useI18n();
  const open = useExternalLinkOpener();
  const prIdentity = identity(pr);
  const decisionIdentity = decision ? identity(decision) : undefined;
  const parsed =
    prIdentity ??
    (decisionIdentity?.number === pr.number ? decisionIdentity : undefined);
  if (!parsed) return null;
  const slug = parsed.repoSlug.toLowerCase();
  if (repo) {
    const selector = normalizeRepoSelector(repo);
    const normalizedSlug = normalizeRepoSelector(slug);
    if (
      selector !== normalizedSlug &&
      `github.com/${selector}` !== normalizedSlug
    ) {
      return null;
    }
  }
  const url = parsed.url.toLowerCase();
  const matchingDecision =
    decision && decisionIdentity?.url.toLowerCase() === url ? decision : null;
  const current: LayerPr = {
    state: matchingDecision?.state ?? pr.state,
    headRefName: matchingDecision?.headRefName ?? pr.headRefName,
    baseRefName: matchingDecision?.baseRefName ?? pr.baseRefName,
  };
  const effectiveListedComplete =
    repo !== undefined && listedPrs.length === 0 && listedPrsComplete === true
      ? undefined
      : listedPrsComplete;
  const layer = sessions
    ? resolveLayer(
        sessions.filter(
          (s) =>
            Boolean(s && typeof s === 'object') &&
            s.workspaceCwd === workspaceCwd,
        ),
        url,
        current,
        listedPrs,
        effectiveListedComplete,
      )
    : undefined;
  const compare = `https://${parsed.repoSlug}/compare/`;
  const stale = Boolean(
    layer?.base &&
      layer?.head &&
      (layer.stale ||
        [pr.headSha, matchingDecision?.headSha, filesHead]
          .map(fullSha)
          .some((value) => value && value !== layer.head)),
  );
  const link = (href: string, label: string) => (
    <a
      className={styles.openGitHubLink}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(event) => open(event, href)}
    >
      {label}
    </a>
  );
  return (
    <div className={styles.diffLinks} data-testid="pr-detail-diffs">
      {link(`${parsed.url}/files`, t('githubPrDetail.fullDiff'))}
      {layer && (
        <>
          <span>
            {t('githubPrDetail.comparison')}{' '}
            <bdi dir="ltr">
              #{layer.number} → #{pr.number}
            </bdi>
          </span>
          {layer.base &&
            layer.head &&
            link(
              `${compare}${layer.base}...${layer.head}`,
              `${t('githubPrDetail.pinned')} ${layer.base.slice(0, 7)}…${layer.head.slice(0, 7)}`,
            )}
          {link(
            `${compare}refs/pull/${layer.number}/head...refs/pull/${pr.number}/head`,
            t('githubPrDetail.latest'),
          )}
          <span>{t('githubPrDetail.compareScope')}</span>
        </>
      )}
      {stale && <span>{t('githubPrDetail.stale')}</span>}
      {layer && (!layer.base || !layer.head) && (
        <span>{t('githubPrDetail.unknown')}</span>
      )}
    </div>
  );
}
