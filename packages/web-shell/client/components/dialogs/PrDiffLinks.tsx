/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonGitHubPrDecision,
  DaemonGitHubPullRequest,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { useI18n } from '../../i18n';
import { parseGitHubPrUrl } from '../pr-panel/pr-link';
import { isDaemonSessionPrInfo } from '@qwen-code/sdk-protocol/session-pr';
import { deriveSessionStacks, isDelivery } from '../sidebar/session-stack';
import { deriveStackLifecycle } from '../sidebar/session-stack-lifecycle';
import styles from './GitHubPrDetailView.module.css';

function identity(pr: { number: number; url: string }) {
  const parsed = parseGitHubPrUrl(pr.url);
  if (
    !parsed ||
    parsed.number !== pr.number ||
    !pr.url.startsWith('https://') ||
    pr.url.includes('\\')
  )
    return;
  return parsed;
}

function fullSha(value?: string) {
  return value && /^[a-f0-9]{40}$/i.test(value) && !/^0+$/.test(value)
    ? value.toLowerCase()
    : undefined;
}

function staleSha(value?: string) {
  return value && /^[a-f0-9]{7,64}$/i.test(value) && !/^0+$/.test(value)
    ? value.toLowerCase()
    : undefined;
}

function staleAgainstCreationBase(
  up: { activity?: { headSha?: string } },
  target: DaemonSessionSummary,
) {
  const head = staleSha(up.activity?.headSha);
  const base = staleSha(
    target.worktree?.baseCommit ??
      target.branch?.baseCommit ??
      target.baseCommit,
  );
  return Boolean(
    head &&
      base &&
      head !== base &&
      !head.startsWith(base) &&
      !base.startsWith(head),
  );
}

function bindingIdentity(pr: { number: number; url: string }) {
  const raw = pr.url;
  // eslint-disable-next-line no-control-regex -- reject control characters in stored URLs
  if (!raw || raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) {
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return;
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username ||
    parsed.password
  ) {
    return;
  }
  const pathname = parsed.pathname.replace(/\/+$/, '');
  const match =
    /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)(?:(?:\.(?:diff|patch))|\/(?:files|commits))?$/i.exec(
      pathname,
    );
  if (!match) return;
  const [, owner, repo, numberText] = match;
  if (
    !owner ||
    !repo ||
    owner === '.' ||
    owner === '..' ||
    repo === '.' ||
    repo === '..'
  ) {
    return;
  }
  const number = Number(numberText);
  if (!Number.isSafeInteger(number) || number < 1 || number !== pr.number) {
    return;
  }
  const host = parsed.host.toLowerCase();
  const path = `/${owner.toLowerCase()}/${repo.toLowerCase()}`;
  return {
    url: `https://${host}${path}/pull/${number}`,
    repoSlug: `${host}${path}`,
  };
}

function resolveLayer(
  sessions: readonly DaemonSessionSummary[],
  url: string,
  pr: DaemonGitHubPullRequest | DaemonGitHubPrDecision,
  listedPrs: readonly DaemonGitHubPullRequest[],
) {
  if (pr.state !== 'open' && pr.state !== 'draft') return;
  const deliveries = sessions.map((s) => ({
    ...s,
    prs: s.prs?.filter(isDelivery),
  }));
  const bindings = deliveries.flatMap((session) =>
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
  const targets = bindings.filter((b) => b.key === url);
  if (!targets.length) return;
  if (targets.length !== 1) return null;
  const targetBinding = targets[0]!;
  const { session: target, bound: down } = targetBinding;
  const slug = targetBinding.slug;
  if (!slug) return null;
  const exact =
    down.dependsOnPrs !== undefined || down.dependsOnPrsUpdatedAt !== undefined;
  let up: typeof down | undefined;
  let stale = false;
  if (exact) {
    const ref = down.dependsOnPrs?.[0];
    if (!ref || !isDaemonSessionPrInfo(down)) return null;
    const key = ref.url.toLowerCase();
    const owners = bindings.filter((b) => b.key === key);
    if (owners.length !== 1) return null;
    up = owners[0]!.bound;
    if (!isDaemonSessionPrInfo(up)) return null;
    const visited = new Set<string>();
    const visiting = new Set<string>();
    const hasCycle = (current: string): boolean => {
      if (current === url) return true;
      if (visiting.has(current)) return true;
      if (visited.has(current)) return false;
      visiting.add(current);
      for (const binding of bindings) {
        if (binding.key !== current) continue;
        const next = binding.bound.dependsOnPrs?.[0]?.url.toLowerCase();
        if (next && hasCycle(next)) return true;
      }
      visiting.delete(current);
      visited.add(current);
      return false;
    };
    if (hasCycle(key)) return null;
    stale = Boolean(
      owners[0]!.session.sessionId !== target.sessionId &&
        target.prs?.length === 1 &&
        staleAgainstCreationBase(up, target),
    );
  } else {
    const upstreams = deriveSessionStacks(deliveries).get(
      target.sessionId,
    )?.upstreamSessionIds;
    if (!upstreams?.length) return;
    if (upstreams.length !== 1) return null;
    const edge = deriveStackLifecycle(deliveries, target);
    if (edge) {
      if (
        edge.targetPr !== down ||
        edge.upstream.sessionId !== upstreams[0] ||
        !edge.upstreamPr
      )
        return null;
      const edgeUpstream = edge.upstreamPr;
      const openSiblings = bindings.filter(
        ({ session, bound, slug: bindingSlug }) =>
          session.sessionId === edge.upstream.sessionId &&
          bindingSlug === slug &&
          bound.headRefName === edgeUpstream.headRefName &&
          bound.state !== 'merged' &&
          bound.state !== 'closed',
      );
      up = openSiblings.length === 1 ? openSiblings[0]!.bound : edgeUpstream;
      stale = staleAgainstCreationBase(up, target);
    } else {
      const targetPrs = target.prs ?? [];
      const targetPr =
        [...targetPrs].reverse().find((bound) => bound.state === 'open') ??
        [...targetPrs].reverse()[0];
      if (targetPr !== down) return null;
      const targetBranch = target.worktree?.branch ?? target.branch?.name;
      const targetBaseBranch = (
        target.worktree?.baseBranch ?? target.branch?.baseBranch
      )?.replace(/^origin\//, '');
      const candidates = bindings.filter(
        ({ session, bound, slug: bindingSlug }) =>
          session.sessionId === upstreams[0] &&
          bindingSlug === slug &&
          bound.state !== 'merged' &&
          bound.state !== 'closed' &&
          Boolean(bound.headRefName) &&
          (bound.headRefName === pr.baseRefName ||
            (bound.baseRefName === pr.baseRefName &&
              targetBranch === pr.headRefName &&
              targetBaseBranch === bound.headRefName)),
      );
      if (candidates.length !== 1) return null;
      up = candidates[0]!.bound;
      stale = staleAgainstCreationBase(up, target);
    }
    if (
      !up?.headRefName ||
      !pr.headRefName ||
      !pr.baseRefName ||
      down.headRefName !== pr.headRefName ||
      down.baseRefName !== pr.baseRefName ||
      (up.headRefName !== pr.baseRefName &&
        (up.baseRefName !== pr.baseRefName ||
          (target.worktree?.branch ?? target.branch?.name) !== pr.headRefName ||
          (target.worktree?.baseBranch ?? target.branch?.baseBranch)?.replace(
            /^origin\//,
            '',
          ) !== up.headRefName)) ||
      up.baseRefName === down.headRefName
    )
      return null;
    const upstreamHead = up.headRefName;
    const matches = bindings.filter(
      ({ bound }) =>
        bound.headRefName === upstreamHead &&
        bindingIdentity(bound)?.repoSlug === slug &&
        bound.state !== 'merged' &&
        bound.state !== 'closed',
    );
    if (matches.length !== 1 || matches[0]!.bound !== up) return null;
  }
  if (
    up.state !== 'open' ||
    down.state !== 'open' ||
    up.number === down.number ||
    bindingIdentity(up)?.repoSlug !== slug ||
    (down.headRefName &&
      pr.headRefName &&
      down.headRefName !== pr.headRefName) ||
    (down.baseRefName && pr.baseRefName && down.baseRefName !== pr.baseRefName)
  )
    return null;
  const listed = listedPrs.filter((p) => bindingIdentity(p)?.repoSlug === slug);
  const downstream = listed.find((p) => p.number === down.number);
  if (
    downstream &&
    (downstream.state === 'closed' ||
      downstream.state === 'merged' ||
      (down.headRefName && downstream.headRefName !== down.headRefName) ||
      (down.baseRefName &&
        downstream.baseRefName &&
        downstream.baseRefName !== down.baseRefName))
  )
    return null;
  const upstream = listed.find((p) => p.number === up.number);
  if (
    upstream &&
    (upstream.state === 'merged' ||
      upstream.state === 'closed' ||
      (up.headRefName && upstream.headRefName !== up.headRefName) ||
      (!exact &&
        up.headRefName !== pr.baseRefName &&
        upstream.baseRefName !== pr.baseRefName))
  )
    return null;
  if (
    !exact &&
    listed.some(
      (p) =>
        p.number !== up.number &&
        p.headRefName === up.headRefName &&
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
  decision,
  filesHead,
}: {
  pr: DaemonGitHubPullRequest;
  repo?: string;
  workspaceCwd: string;
  sessions?: readonly DaemonSessionSummary[];
  listedPrs?: readonly DaemonGitHubPullRequest[];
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
  if (
    repo &&
    repo.toLowerCase() !== slug &&
    `github.com/${repo.toLowerCase()}` !== slug
  )
    return null;
  const url = parsed.url.toLowerCase();
  const matchingDecision =
    decision && decisionIdentity?.url.toLowerCase() === url ? decision : null;
  const current = matchingDecision ?? pr;
  const layer = sessions
    ? resolveLayer(
        sessions.filter((s) => s.workspaceCwd === workspaceCwd),
        url,
        current,
        listedPrs,
      )
    : undefined;
  const compare = `https://${parsed.repoSlug}/compare/`;
  const stale =
    layer?.stale ||
    (layer?.head &&
      [pr.headSha, matchingDecision?.headSha, filesHead]
        .map(fullSha)
        .some((value) => value && value !== layer.head));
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
