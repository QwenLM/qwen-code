/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Identity of a PR url as `host/owner/repo` plus number, tolerant of the
 * spellings the bind path accepts (`www.`, `http:`, a `/files` suffix,
 * case). Wider than `canonicalSessionPrUrl` on purpose: same-PR identity
 * everywhere else (re-binds, the sidecar's write gate, the session-list
 * merge) keeps the canonical rule. Shared by the PR refresh sweep and the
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
    /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/|\.diff$|\.patch$|$)/.exec(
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
 * identity key: `pullRequestKey` drops the port because identity comparisons
 * (`canonicalSessionPrUrl`, `samePullRequest`, the watch file key) must treat
 * `host:8443/o/r` and `host/o/r` as one repository. This spelling only ever
 * addresses a query; every comparison keeps using `pullRequestKey`.
 *
 * Normalised as the resolve route normalises a URL host: lowercased, `www.`
 * stripped, with `URL.host`'s own default-port elision (`:443` on https).
 */
export function pullRequestRepoSelector(url: string): string | undefined {
  const key = pullRequestKey(url);
  if (!key) return undefined;
  let host: string;
  try {
    host = new URL(url).host.toLowerCase().replace(/^www\./, '');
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
