/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// A leading dash makes the value flag-shaped on the command line
// (`--repo -evil/repo` misparses as flags). Only the OWNER half bans it:
// GitHub owners cannot start with a hyphen, but REPO names can (real repo
// `yezhaodan/-Git` has existed since 2018) — banning it on the repo half
// would make real repositories unreviewable for zero protection.
const OWNER_SEGMENT = /^(?!-)[A-Za-z0-9._-]+$/;
const REPO_SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * `owner/repo` — the owner half may not start with a dash and neither half
 * may be a dot segment.
 *
 * The character class alone admits `../repo`, `owner/..` and `./repo`: `.`
 * and `..` are made of legal characters and mean something else entirely
 * once they reach a URL path. One home for the rule — submit's --repo
 * check and compose-review's plan identity both build API/anchor URLs
 * from it, and a hardening that lands in only one of them leaves the
 * other URL-building site on the stale rule.
 */
export function isOwnerRepo(repo: string): boolean {
  const [owner, repoName] = repo.split('/');
  return (
    repo.split('/').length === 2 &&
    OWNER_SEGMENT.test(owner) &&
    REPO_SEGMENT.test(repoName) &&
    owner !== '.' &&
    owner !== '..' &&
    repoName !== '.' &&
    repoName !== '..'
  );
}
