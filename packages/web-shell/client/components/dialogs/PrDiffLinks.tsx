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
import { deriveSessionStacks } from '../sidebar/session-stack';
import { deriveStackLifecycle } from '../sidebar/session-stack-lifecycle';
import { formatPrBranchDisplay } from './github-prs-filter-model';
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

function resolveLayer(
  sessions: readonly DaemonSessionSummary[],
  url: string,
  pr: DaemonGitHubPullRequest | DaemonGitHubPrDecision,
  listedPrs: readonly DaemonGitHubPullRequest[],
) {
  if (pr.state !== 'open' && pr.state !== 'draft') return;
  const targets = sessions.filter((session) =>
    session.prs?.some(
      (bound) =>
        bound.source !== 'review' && identity(bound)?.url.toLowerCase() === url,
    ),
  );
  if (targets.length !== 1) return;
  const target = targets[0]!;
  const upstreams = deriveSessionStacks(sessions).get(
    target.sessionId,
  )?.upstreamSessionIds;
  if (!upstreams?.length) return;
  if (upstreams.length !== 1) return null;
  const edge = deriveStackLifecycle(sessions, target);
  if (!edge) return null;
  const { upstreamPr: up, targetPr: down } = edge;
  if (
    !up ||
    !down ||
    edge.upstream.sessionId !== upstreams[0] ||
    up.state !== 'open' ||
    down.state !== 'open' ||
    up.number === down.number ||
    identity(down)?.url.toLowerCase() !== url ||
    !pr.headRefName ||
    down.headRefName !== pr.headRefName ||
    !pr.baseRefName ||
    down.baseRefName !== pr.baseRefName ||
    !up.headRefName ||
    (up.headRefName !== pr.baseRefName &&
      (up.baseRefName !== pr.baseRefName ||
        (target.worktree?.branch ?? target.branch?.name) !== pr.headRefName ||
        (target.worktree?.baseBranch ?? target.branch?.baseBranch)?.replace(
          /^origin\//,
          '',
        ) !== up.headRefName)) ||
    up.baseRefName === down.headRefName ||
    identity(up)?.repoSlug.toLowerCase() !==
      identity(down)?.repoSlug.toLowerCase()
  )
    return null;
  const slug = identity(up)?.repoSlug.toLowerCase();
  const matches = sessions
    .flatMap((s) => s.prs ?? [])
    .filter(
      (p) =>
        p.source !== 'review' &&
        p.headRefName === up.headRefName &&
        identity(p)?.repoSlug.toLowerCase() === slug,
    );
  if (matches.length !== 1) return null;
  const listed = listedPrs.filter(
    (p) => identity(p)?.repoSlug.toLowerCase() === slug,
  );
  const upstream = listed.find((p) => p.number === up.number);
  if (
    upstream &&
    (upstream.state === 'merged' ||
      upstream.state === 'closed' ||
      upstream.headRefName !== up.headRefName ||
      (up.headRefName !== pr.baseRefName &&
        upstream.baseRefName !== pr.baseRefName))
  )
    return null;
  if (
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
  return {
    number: up.number,
    base,
    head: fullSha(down.activity?.headSha),
    stale:
      edge.state === 'upstream-updated-stale' ||
      (base && observedBase && base !== observedBase),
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
  const parsed = identity(pr);
  if (!parsed) return null;
  const slug = parsed.repoSlug.toLowerCase();
  if (
    repo &&
    repo.toLowerCase() !== slug &&
    `github.com/${repo.toLowerCase()}` !== slug
  )
    return null;
  const url = parsed.url.toLowerCase();
  if (decision && identity(decision)?.url.toLowerCase() !== url) return null;
  const current = decision ?? pr;
  const layer = sessions
    ? resolveLayer(
        sessions.filter((s) => s.workspaceCwd === workspaceCwd),
        url,
        current,
        listedPrs,
      )
    : undefined;
  const stacked =
    layer !== undefined ||
    (sessions &&
      formatPrBranchDisplay({
        headRefName: current.headRefName ?? '',
        baseRefName: current.baseRefName,
      }).isStacked);
  const compare = `https://${parsed.repoSlug}/compare/`;
  const stale =
    layer?.stale ||
    (layer?.head &&
      [pr.headSha, decision?.headSha, filesHead]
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
      {stacked && (!layer?.base || !layer.head) && (
        <span>{t('githubPrDetail.unknown')}</span>
      )}
    </div>
  );
}
