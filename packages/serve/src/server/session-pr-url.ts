/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { canonicalGhRepoHost } from '@qwen-code/qwen-code-core/utils/github-prs.js';

/**
 * Identity of a PR url as `host/owner/repo` plus number, tolerant of the
 * spellings the bind path accepts (`www.`, `http:`, a `/files` suffix,
 * case). Same-PR identity in re-binds, the sidecar write gate and the
 * session-list merge uses the same wider `canonicalDependencyBindingUrl ??
 * canonicalSessionPrUrl` composition. Shared by the PR refresh sweep and the
 * PR-state watch observation so both normalise a binding URL identically.
 */
export function pullRequestKey(
  url: string,
): { repo: string; number: number } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  // GitHub also serves `/pull/N.diff` and `/pull/N.patch`.
  const match =
    /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/|\.diff$|\.patch$|$)/i.exec(
      parsed.pathname,
    );
  if (!match) return undefined;
  const host = parsed.hostname.replace(/^www\./, '');
  return {
    repo: `${host}/${match[1]}/${match[2]}`.toLowerCase(),
    number: Number(match[3]),
  };
}

/**
 * The `host/owner/repo` a binding URL names as a `gh --repo` selector, with a
 * non-default port KEPT — the port is part of the endpoint gh must reach, and
 * dropping it queries an Enterprise host on 443 forever. Deliberately not the
 * identity key: `pullRequestKey` drops the port because the repository-identity
 * comparisons (`samePullRequest`, the watch file key, the sweep's `isForeign`)
 * must treat `host:8443/o/r` and `host/o/r` as one repository. This spelling
 * only ever addresses a query.
 *
 * `canonicalSessionPrUrl` is NOT one of those: it keeps `URL.origin`, port
 * included, and it is the gate every state/issue snapshot write passes — so a
 * port-bearing binding only accepts an answer spelled with the same port.
 *
 * Normalised as an endpoint host (`canonicalGhRepoHost`): lowercased, default
 * port elided (`:443` on https), non-default port kept, and `www.` folded only
 * for `github.com` (an enterprise `www.` host is a distinct endpoint).
 */
export function pullRequestRepoSelector(url: string): string | undefined {
  const key = pullRequestKey(url);
  if (!key) return undefined;
  let host: string;
  try {
    // ENDPOINT spelling, not identity: `www.ghe.corp.example` is not its apex,
    // and gh holds a credential only for the host the binding actually named.
    // `www.github.com` is the same site as the apex, so it still folds.
    host = canonicalGhRepoHost(new URL(url).host);
  } catch {
    return undefined;
  }
  const slash = key.repo.indexOf('/');
  if (!host || slash <= 0) return undefined;
  return `${host}/${key.repo.slice(slash + 1)}`;
}

export function samePullRequest(left: string, right: string): boolean {
  const a = pullRequestKey(left);
  const b = pullRequestKey(right);
  return (
    a !== undefined &&
    b !== undefined &&
    a.repo === b.repo &&
    a.number === b.number
  );
}
