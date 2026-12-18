/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionPrState } from '../services/session-pr-service.js';

/**
 * One PR in a head-branch listing: the fields `gh pr create` attribution
 * checks before persisting a session binding.
 */
export interface PullRequestHeadMatch {
  number: number;
  url: string;
  state: SessionPrState;
  headRefName?: string;
  /** Login of the head repository owner when gh returned it. */
  headOwner?: string;
}

/**
 * Result of listing a repo's PRs for an explicit head branch. `error` fails
 * closed (timeout, rate limit, unavailable, unparseable); `ok` with an empty
 * list is a proved absence.
 */
export type HeadPullRequestsSnapshot =
  | { status: 'error' }
  | { status: 'ok'; prs: PullRequestHeadMatch[] };

/** Splits a `--head` value (`owner:branch` or `branch`) into its components. */
export function parsePrHeadSpec(head: string): {
  owner?: string;
  branch: string;
} {
  const separator = head.indexOf(':');
  if (separator === -1) return { branch: head };
  const owner = head.slice(0, separator);
  const branch = head.slice(separator + 1);
  return owner !== '' ? { owner, branch } : { branch };
}

/** The branch part of a `--head` value (`owner:branch` or `branch`). */
export function headBranchName(head: string): string {
  return parsePrHeadSpec(head).branch;
}

/**
 * Whether `pr` matches the explicit `--head` spec (`owner:branch` or
 * `branch`). When an owner prefix was specified, the PR's head repository
 * owner must match case-insensitively so another user's same-named branch PR
 * cannot be bound in its place.
 */
export function matchesPrHeadSpec(
  pr: PullRequestHeadMatch,
  head: string,
): boolean {
  const { owner, branch } = parsePrHeadSpec(head);
  if (branch === '' || pr.headRefName !== branch) return false;
  if (owner !== undefined) {
    if (
      pr.headOwner === undefined ||
      pr.headOwner.toLowerCase() !== owner.toLowerCase()
    ) {
      return false;
    }
  }
  return true;
}

/** Builds the `gh pr list` argv for looking up PRs by head branch name. */
export function buildHeadPrListArgs(branch: string, repo?: string): string[] {
  const args = [
    'pr',
    'list',
    '--head',
    branch,
    '--state',
    'all',
    '--limit',
    '20',
    '--json',
    'number,url,state,headRefName,headRepositoryOwner',
  ];
  if (repo !== undefined) args.push('--repo', repo);
  return args;
}

/** Parses `gh pr list --json ...` output; returns undefined on malformed data. */
export function parseHeadPullRequests(
  stdout: string,
): PullRequestHeadMatch[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const prs: PullRequestHeadMatch[] = [];
  for (const raw of parsed) {
    if (typeof raw !== 'object' || raw === null) return undefined;
    const entry = raw as {
      number?: unknown;
      url?: unknown;
      state?: unknown;
      headRefName?: unknown;
      headRepositoryOwner?: unknown;
    };
    const state =
      typeof entry.state === 'string' ? entry.state.toLowerCase() : undefined;
    if (
      typeof entry.number !== 'number' ||
      typeof entry.url !== 'string' ||
      (state !== 'open' && state !== 'merged' && state !== 'closed')
    ) {
      return undefined;
    }
    const rawOwner =
      typeof entry.headRepositoryOwner === 'object' &&
      entry.headRepositoryOwner !== null
        ? (entry.headRepositoryOwner as { login?: unknown }).login
        : undefined;
    prs.push({
      number: entry.number,
      url: entry.url,
      state,
      ...(typeof entry.headRefName === 'string'
        ? { headRefName: entry.headRefName }
        : {}),
      ...(typeof rawOwner === 'string' && rawOwner !== ''
        ? { headOwner: rawOwner }
        : {}),
    });
  }
  return prs;
}

/** Picks the active PR from a branch-name fallback listing (open first). */
export function pickBranchPullRequestMatch(
  prs: readonly PullRequestHeadMatch[],
  branch: string,
): PullRequestHeadMatch | undefined {
  const matching = prs.filter(
    (pr) => pr.headRefName === undefined || pr.headRefName === branch,
  );
  return matching.find((pr) => pr.state === 'open') ?? matching[0];
}
