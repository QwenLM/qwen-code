/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { canonicalSessionPrUrl } from '../../utils/pr-command';

function isPrShape(value: unknown): value is DaemonSessionPrInfo {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const pr = value as Partial<DaemonSessionPrInfo>;
  return (
    typeof pr.number === 'number' &&
    Number.isSafeInteger(pr.number) &&
    pr.number > 0 &&
    typeof pr.url === 'string' &&
    pr.url.length > 0
  );
}

export function isDelivery(pr: DaemonSessionPrInfo): boolean {
  if (!isPrShape(pr)) return false;
  return pr.source !== 'review' && pr.role !== 'review' && pr.role !== 'verify';
}

export function stackDeliveriesNewestFirst(
  prs: readonly DaemonSessionPrInfo[] | undefined,
): DaemonSessionPrInfo[] {
  if (!Array.isArray(prs)) return [];
  const seen = new Set<string>();
  const deliveries: DaemonSessionPrInfo[] = [];
  for (let i = prs.length - 1; i >= 0; i -= 1) {
    const pr = prs[i];
    if (!isDelivery(pr)) continue;
    // PR subpages share one snapshot; unrecognized URLs must stay distinct.
    const repo = prRepoKey(pr);
    const key = repo
      ? `${pr.number}:repo:${repo}`
      : `${pr.number}:url:${canonicalSessionPrUrl(pr.url)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deliveries.push(pr);
  }
  return deliveries;
}

export function selectStackMemberDeliveryPr(
  prs: readonly DaemonSessionPrInfo[] | undefined,
): DaemonSessionPrInfo | undefined {
  const deliveries = stackDeliveriesNewestFirst(prs);
  return deliveries.find(isActivePrState) ?? deliveries[0];
}

function isSessionRow(value: unknown): value is DaemonSessionSummary {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      typeof (value as { sessionId?: unknown }).sessionId === 'string',
  );
}

function sessionPrs(
  session: DaemonSessionSummary,
): readonly DaemonSessionPrInfo[] {
  if (!session || !Array.isArray(session.prs)) return [];
  return session.prs.filter(isPrShape);
}

function canonicalPrHost(host: string): string {
  const normalized = host.toLowerCase();
  return normalized === 'www.github.com' ? 'github.com' : normalized;
}

const EXACT_DECLARATION_URL =
  /^https:\/\/[\w.-]+(?::\d+)?\/[\w.-]+\/[\w.-]+\/pull\/([1-9]\d*)$/;

function isValidDeclarationHostname(hostname: string): boolean {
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

export function isExactDeclarationRef(
  value: unknown,
): value is { number: number; url: string } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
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

export function exactPrDeclarationKey(pr: {
  number: number;
  url: string;
}): string | undefined {
  if (typeof pr?.url !== 'string' || pr.url.length > 2048) return undefined;
  const match = EXACT_DECLARATION_URL.exec(pr.url);
  if (!match) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(pr.url);
  } catch {
    return undefined;
  }
  if (parsed.href !== pr.url || !isValidDeclarationHostname(parsed.hostname)) {
    return undefined;
  }
  const number = Number(match[1]);
  if (!Number.isSafeInteger(number) || number !== pr.number) return undefined;
  return `https://${canonicalPrHost(parsed.host)}${parsed.pathname.toLowerCase()}`;
}

function hasValidDeclarationTimestamp(pr: DaemonSessionPrInfo): boolean {
  const updatedAt = pr.dependsOnPrsUpdatedAt;
  return (
    updatedAt === undefined ||
    (typeof updatedAt === 'string' &&
      updatedAt.length <= 64 &&
      Number.isFinite(Date.parse(updatedAt)))
  );
}

export function exactDeclaredDependency(
  pr: DaemonSessionPrInfo,
): { ownKey: string; refKey: string } | undefined {
  if (!pr || typeof pr !== 'object') return undefined;
  if (
    (pr.source !== 'create' && pr.source !== 'worktree') ||
    pr.role === 'review' ||
    pr.role === 'verify'
  ) {
    return undefined;
  }
  if (!hasValidDeclarationTimestamp(pr)) return undefined;
  const raw = pr.dependsOnPrs;
  if (!Array.isArray(raw) || raw.length !== 1) return undefined;
  const ref = raw[0];
  if (!isExactDeclarationRef(ref)) return undefined;
  const ownKey = exactPrDeclarationKey(pr);
  const refKey = exactPrDeclarationKey(ref);
  if (!ownKey || !refKey || ownKey === refKey) return undefined;
  return { ownKey, refKey };
}

/** Canonical browser-safe PR identity for stored binding and compare matching. */
export function prBindingIdentity(pr: { number: number; url: string }) {
  const raw = pr?.url;
  if (
    typeof raw !== 'string' ||
    !raw ||
    raw.includes('\\') ||
    // eslint-disable-next-line no-control-regex -- reject control characters in stored URLs
    /[\u0000-\u001f\u007f]/.test(raw)
  ) {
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
  // Mirror canonicalDependencyBindingUrl's suffix rule (any `/…` tail or
  // `.diff`/`.patch`) while keeping the stricter segment, number and credential
  // guards for browser-safe link construction.
  const match =
    /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)(?:\/.*|\.(?:diff|patch))?$/i.exec(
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
  const host = canonicalPrHost(parsed.host);
  const path = `/${owner.toLowerCase()}/${repo.toLowerCase()}`;
  return {
    url: `https://${host}${path}/pull/${number}`,
    repoSlug: `${host}${path}`,
  };
}

/**
 * Evidence for a stack edge, strongest first. `pr-branch` and `worktree-branch`
 * are derived from data the daemon already publishes; `explicit` is the
 * dependency field a later slice adds to the session summary, read defensively
 * so this module works against daemons that do not send it yet.
 */
export type SessionStackRelationSource =
  | 'pr-branch'
  | 'worktree-branch'
  | 'explicit';

const RELATION_PRIORITY: Record<SessionStackRelationSource, number> = {
  'pr-branch': 0,
  'worktree-branch': 1,
  explicit: 2,
};

/**
 * A PR or worktree based on the trunk is not stacked on a sibling: every
 * session in the repository shares that base, so matching it would chain the
 * whole workspace into one false stack.
 */
const TRUNK_BRANCH_NAMES = new Set([
  'main',
  'master',
  'develop',
  'development',
  'trunk',
  'staging',
  'stable',
  'HEAD',
  'origin/main',
  'origin/master',
  'origin/develop',
  'origin/development',
  'origin/trunk',
  'origin/staging',
  'origin/stable',
]);

/** True when `value` names the repository trunk rather than a stack branch. */
export function isStackTrunkBranch(value: string | undefined): boolean {
  const trimmed = trimmedBranch(value);
  if (!trimmed) return false;
  return (
    TRUNK_BRANCH_NAMES.has(trimmed) ||
    TRUNK_BRANCH_NAMES.has(shortBranchName(trimmed))
  );
}

export interface SessionStackInfo {
  /** Sessions this one builds on, strongest evidence first. */
  upstreamSessionIds: readonly string[];
  /** Sessions that build on this one. */
  downstreamSessionIds: readonly string[];
  /** 1-based topological layer from the bottom of the stack; parallel branches share a layer. */
  stackPosition: number;
  /** Total topological layers in the stack; always >= 2 for an entry in the map. */
  stackSize: number;
  /** The stack's session ids, bottom → top. */
  stackChain: readonly string[];
  /** Keep each member's workspace when two catalogs reuse a session ID. */
  stackMembers: readonly DaemonSessionSummary[];
}

interface StackEdge {
  upstream: string;
  downstream: string;
  source: SessionStackRelationSource;
}

export function stackDeliveryUrl({ url, number }: DaemonSessionPrInfo): string {
  if (typeof url !== 'string') return '';
  const match =
    /^(https?:\/\/[^/?#@\s]+\/[\w.-]+\/[\w.-]+)\/pull\/([1-9]\d{0,9})([./?#].*)?$/i.exec(
      url.trim(),
    );
  if (!match || Number(match[2]) !== number) return url;
  const parent = `${match[1]}/pull/${number}`;
  const suffix = match[3] ?? '';
  if (/^(?:\/checks|\.(?:diff|patch))\/*(?:[?#]|$)/i.test(suffix))
    return parent;
  return (
    parent + suffix.replace(/^(\/(?:files|commits))?\/{2,}(?=[?#]|$)/i, '$1')
  );
}

/** `host/owner/repo` of a PR url, shared by stack derivation and lifecycle matching. */
export function prRepoKey(pr: DaemonSessionPrInfo): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(stackDeliveryUrl(pr));
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return undefined;
  }
  if (parsed.username || parsed.password) return undefined;
  const path = parsed.pathname.replace(/\/+$/, '');
  const match =
    /^\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d{0,9})(?:\/(?:files|commits)|\.(?:diff|patch))?$/i.exec(
      path,
    );
  if (!match || Number(match[3]) !== pr.number) return undefined;
  return `${canonicalPrHost(parsed.host)}/${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}`;
}

// Only ASCII space is padding. Git permits other space characters in refs.
const BRANCH_EDGE_SPACE = /^ *[^\S ]|[^\S ] *$/u;
const BRANCH_UNSAFE_CHAR = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;
const BRANCH_DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;
const BRANCH_EMOJI_BASE = /\p{Extended_Pictographic}/u;
const BRANCH_EMOJI_MODIFIER = /\p{Emoji_Modifier}/u;
const KEYCAP_BASE = /^[0-9#*]$/;

function hasUnsafeBranchCharacter(value: string): boolean {
  if (BRANCH_UNSAFE_CHAR.test(value)) return true;
  const chars = Array.from(value);
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index]!;
    if (!BRANCH_DEFAULT_IGNORABLE.test(char)) continue;
    if (char !== '\uFE0E' && char !== '\uFE0F') return true;
    const previous = chars[index - 1];
    const beforePrevious = chars[index - 2];
    const next = chars[index + 1];
    const afterEmoji =
      previous !== undefined &&
      (BRANCH_EMOJI_BASE.test(previous) ||
        (BRANCH_EMOJI_MODIFIER.test(previous) &&
          beforePrevious !== undefined &&
          BRANCH_EMOJI_BASE.test(beforePrevious)));
    const afterKeycapBase =
      previous !== undefined && KEYCAP_BASE.test(previous) && next === '\u20E3';
    if (!afterEmoji && !afterKeycapBase) return true;
  }
  return false;
}

export function trimmedBranch(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    BRANCH_EDGE_SPACE.test(value) ||
    hasUnsafeBranchCharacter(value)
  )
    return undefined;
  return value.trim() || undefined;
}

const ASCII_BLANK_REF = /^ *$/;

export function hasProvidedBranchRef(value: unknown): boolean {
  return typeof value === 'string' && !ASCII_BLANK_REF.test(value);
}

export function hasUnsupportedBranchRef(value: unknown): boolean {
  return hasProvidedBranchRef(value) && trimmedBranch(value) === undefined;
}

export function hasUnsupportedTargetRefs(
  session: DaemonSessionSummary,
  handoffs?: HandedOffPrIndex,
): boolean {
  const prs = sessionPrs(session);
  for (let i = prs.length - 1; i >= 0; i -= 1) {
    const pr = prs[i]!;
    if (!isDelivery(pr) || handoffs?.isHandedOffPr(session, pr)) continue;
    const rawBase = pr.baseRefName;
    if (trimmedBranch(rawBase) === undefined) {
      if (hasUnsupportedBranchRef(rawBase)) return true;
      continue;
    }
    return hasUnsupportedBranchRef(pr.headRefName);
  }
  return false;
}

function isActivePrState(pr: DaemonSessionPrInfo): boolean {
  const state: unknown = pr.state;
  return state === undefined || state === 'open' || state === 'draft';
}

function rawDeclarationSnapshotKey(pr: DaemonSessionPrInfo): string {
  return `${pr.source ?? ''}|${pr.dependsOnPrsUpdatedAt ?? ''}|${
    pr.dependsOnPrs === undefined ? '' : JSON.stringify(pr.dependsOnPrs)
  }`;
}

function sameDeclarationSnapshot(
  first: DaemonSessionPrInfo,
  second: DaemonSessionPrInfo,
): boolean {
  const firstExact = exactDeclaredDependency(first);
  const secondExact = exactDeclaredDependency(second);
  if (firstExact && secondExact) {
    return (
      firstExact.ownKey === secondExact.ownKey &&
      firstExact.refKey === secondExact.refKey
    );
  }
  return rawDeclarationSnapshotKey(first) === rawDeclarationSnapshotKey(second);
}

function normalizedSnapshotBranch(value: unknown): string {
  if (typeof value !== 'string') return '';
  const branch = trimmedBranch(value);
  if (branch) return branch.replace(/^origin\//, '');
  return hasUnsupportedBranchRef(value) ? value : '';
}

function normalizedSnapshotSha(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toLowerCase();
  return /^[a-f0-9]{7,64}$/.test(trimmed) ? trimmed : undefined;
}

export function sameStackPrSnapshot(
  first: DaemonSessionPrInfo,
  second: DaemonSessionPrInfo,
): boolean {
  if (!first || !second) return false;
  const firstUrl = prBindingIdentity(first)?.url ?? first.url;
  const secondUrl = prBindingIdentity(second)?.url ?? second.url;
  if (
    first.number !== second.number ||
    firstUrl !== secondUrl ||
    first.source !== second.source ||
    !sameDeclarationSnapshot(first, second) ||
    (first.state ?? 'open') !== (second.state ?? 'open') ||
    normalizedSnapshotBranch(first.headRefName) !==
      normalizedSnapshotBranch(second.headRefName) ||
    normalizedSnapshotBranch(first.baseRefName) !==
      normalizedSnapshotBranch(second.baseRefName)
  ) {
    return false;
  }
  const firstActivity = first.activity;
  const secondActivity = second.activity;
  if (!firstActivity && !secondActivity) return true;
  if (!firstActivity || !secondActivity) return false;
  const firstSha = normalizedSnapshotSha(firstActivity.headSha);
  const secondSha = normalizedSnapshotSha(secondActivity.headSha);
  const firstRawSha =
    typeof firstActivity.headSha === 'string'
      ? firstActivity.headSha.trim().toLowerCase()
      : '';
  const secondRawSha =
    typeof secondActivity.headSha === 'string'
      ? secondActivity.headSha.trim().toLowerCase()
      : '';
  const sameHead =
    firstSha && secondSha
      ? firstSha.startsWith(secondSha) || secondSha.startsWith(firstSha)
      : firstSha === undefined && secondSha === undefined
        ? firstRawSha === secondRawSha
        : false;
  return (
    sameHead &&
    firstActivity.checks === secondActivity.checks &&
    firstActivity.reviewDecision === secondActivity.reviewDecision &&
    firstActivity.mergeable === secondActivity.mergeable
  );
}

export function hasConflictingStackSnapshots(
  snapshots: readonly DaemonSessionPrInfo[],
): boolean {
  for (let i = 0; i < snapshots.length; i += 1) {
    for (let j = i + 1; j < snapshots.length; j += 1) {
      if (!sameStackPrSnapshot(snapshots[i]!, snapshots[j]!)) return true;
    }
  }
  return false;
}

function hasConflictingDeliverySnapshots(
  session: DaemonSessionSummary,
): boolean {
  const byIdentity = new Map<string, DaemonSessionPrInfo[]>();
  for (const pr of sessionPrs(session).filter(isDelivery)) {
    const key = prBindingIdentity(pr)?.url ?? `${pr.number}\u0000${pr.url}`;
    const list = byIdentity.get(key) ?? [];
    list.push(pr);
    byIdentity.set(key, list);
  }
  for (const list of byIdentity.values()) {
    if (hasConflictingStackSnapshots(list)) return true;
  }
  return false;
}

/**
 * True when the session declares dependency metadata (including an explicit
 * cleared declaration carrying only `dependsOnPrsUpdatedAt`) or conflicting
 * delivery snapshots, so branch-name inference must not invent a stack edge.
 */
export function stackBranchInferenceSuppressed(
  session: DaemonSessionSummary,
): boolean {
  return explicitDeclarationPlan(session).suppressBranch;
}

export interface HandedOffPrIndex {
  isHandedOffPr: (
    session: DaemonSessionSummary,
    pr: DaemonSessionPrInfo,
  ) => boolean;
  isHandedOffBranch: (
    session: DaemonSessionSummary,
    shortBranch: string,
  ) => boolean;
  isHandedOffBaseBranch: (
    session: DaemonSessionSummary,
    shortBaseBranch: string,
  ) => boolean;
}

/**
 * Identifies parent-session PR bindings that a descendant session in the same
 * workspace has taken over as its own delivery. A parent orchestrator often
 * opens a PR and then spawns a dedicated child session to maintain it; keeping
 * both bound to the same PR as separate stack owners duplicates the PR in the
 * stack and hijacks downstream upstream resolution.
 */
export function collectHandedOffPrs(
  sessions: readonly DaemonSessionSummary[],
): HandedOffPrIndex {
  const rows = sessions.filter(isSessionRow);
  const parentByScopeKey = new Map<string, string>();
  const ownersByWorkspacePr = new Map<string, Set<string>>();

  for (const session of rows) {
    const workspaceKey = session.workspaceCwd ?? '';
    const parentId = session.parentSessionId;
    if (
      typeof parentId === 'string' &&
      parentId.length > 0 &&
      parentId !== session.sessionId
    ) {
      parentByScopeKey.set(
        `${workspaceKey}\u0000${session.sessionId}`,
        parentId,
      );
    }
    for (const pr of sessionPrs(session)) {
      if (!isDelivery(pr)) continue;
      const identity = prBindingIdentity(pr);
      if (!identity) continue;
      const key = `${workspaceKey}\u0000${identity.url}`;
      const owners = ownersByWorkspacePr.get(key);
      if (owners) owners.add(session.sessionId);
      else ownersByWorkspacePr.set(key, new Set([session.sessionId]));
    }
  }

  const handedOffPrKeys = new Set<string>();
  for (const [workspacePrKey, ownerIds] of ownersByWorkspacePr) {
    if (ownerIds.size < 2) continue;
    const splitAt = workspacePrKey.indexOf('\u0000');
    const workspaceKey = workspacePrKey.slice(0, splitAt);
    const identityUrl = workspacePrKey.slice(splitAt + 1);
    const superseded = new Set<string>();
    for (const ownerId of ownerIds) {
      const visited = new Set<string>([ownerId]);
      let cursor = parentByScopeKey.get(`${workspaceKey}\u0000${ownerId}`);
      while (cursor && !visited.has(cursor)) {
        visited.add(cursor);
        if (ownerIds.has(cursor)) superseded.add(cursor);
        cursor = parentByScopeKey.get(`${workspaceKey}\u0000${cursor}`);
      }
    }
    if (superseded.size === 0 || superseded.size >= ownerIds.size) continue;
    for (const parentId of superseded) {
      handedOffPrKeys.add(
        `${workspaceKey}\u0000${parentId}\u0000${identityUrl}`,
      );
    }
  }

  const handedOffBranches = new Set<string>();
  const handedOffBaseBranches = new Set<string>();
  if (handedOffPrKeys.size > 0) {
    const knownHeadsByWorkspacePr = new Map<string, Set<string>>();
    const knownBasesByWorkspacePr = new Map<string, Set<string>>();
    for (const session of rows) {
      const workspaceKey = session.workspaceCwd ?? '';
      for (const pr of sessionPrs(session)) {
        if (!isDelivery(pr)) continue;
        const identity = prBindingIdentity(pr);
        if (!identity) continue;
        const prKey = `${workspaceKey}\u0000${identity.url}`;
        const head = trimmedBranch(pr.headRefName);
        if (head) {
          const set = knownHeadsByWorkspacePr.get(prKey) ?? new Set<string>();
          set.add(shortBranchName(head));
          knownHeadsByWorkspacePr.set(prKey, set);
        }
        const base = trimmedBranch(pr.baseRefName);
        if (base) {
          const set = knownBasesByWorkspacePr.get(prKey) ?? new Set<string>();
          set.add(shortBranchName(base));
          knownBasesByWorkspacePr.set(prKey, set);
        }
      }
    }
    for (const session of rows) {
      const workspaceKey = session.workspaceCwd ?? '';
      const activeHeads = new Set<string>();
      const activeBases = new Set<string>();
      const handedOffPrIds: string[] = [];
      for (const pr of sessionPrs(session)) {
        if (!isDelivery(pr)) continue;
        const identity = prBindingIdentity(pr);
        if (
          identity &&
          handedOffPrKeys.has(
            `${workspaceKey}\u0000${session.sessionId}\u0000${identity.url}`,
          )
        ) {
          handedOffPrIds.push(`${workspaceKey}\u0000${identity.url}`);
          continue;
        }
        const head = trimmedBranch(pr.headRefName);
        if (head) activeHeads.add(shortBranchName(head));
        const base = trimmedBranch(pr.baseRefName);
        if (base) activeBases.add(shortBranchName(base));
      }
      if (handedOffPrIds.length === 0) continue;
      for (const prKey of handedOffPrIds) {
        for (const shortHead of knownHeadsByWorkspacePr.get(prKey) ?? []) {
          if (!activeHeads.has(shortHead)) {
            handedOffBranches.add(
              `${workspaceKey}\u0000${session.sessionId}\u0000${shortHead}`,
            );
          }
        }
        for (const shortBase of knownBasesByWorkspacePr.get(prKey) ?? []) {
          if (!activeBases.has(shortBase)) {
            handedOffBaseBranches.add(
              `${workspaceKey}\u0000${session.sessionId}\u0000${shortBase}`,
            );
          }
        }
      }
    }
  }

  return {
    isHandedOffPr(session, pr) {
      if (handedOffPrKeys.size === 0) return false;
      const identity = prBindingIdentity(pr);
      if (!identity) return false;
      return handedOffPrKeys.has(
        `${session.workspaceCwd ?? ''}\u0000${session.sessionId}\u0000${identity.url}`,
      );
    },
    isHandedOffBranch(session, shortBranch) {
      if (handedOffBranches.size === 0) return false;
      return handedOffBranches.has(
        `${session.workspaceCwd ?? ''}\u0000${session.sessionId}\u0000${shortBranch}`,
      );
    },
    isHandedOffBaseBranch(session, shortBaseBranch) {
      if (handedOffBaseBranches.size === 0) return false;
      return handedOffBaseBranches.has(
        `${session.workspaceCwd ?? ''}\u0000${session.sessionId}\u0000${shortBaseBranch}`,
      );
    },
  };
}

function explicitDeclarationPlan(
  session: DaemonSessionSummary,
  handoffs?: HandedOffPrIndex,
): {
  suppressBranch: boolean;
  validPrs: DaemonSessionPrInfo[];
} {
  if (hasConflictingDeliverySnapshots(session)) {
    return { suppressBranch: true, validPrs: [] };
  }
  const declaring = sessionPrs(session).filter(
    (pr) =>
      isDelivery(pr) &&
      !handoffs?.isHandedOffPr(session, pr) &&
      (pr.dependsOnPrs !== undefined || pr.dependsOnPrsUpdatedAt !== undefined),
  );
  if (declaring.length === 0) {
    return { suppressBranch: false, validPrs: [] };
  }
  const active = declaring.filter(isActivePrState);
  if (active.length > 0) {
    return {
      suppressBranch: true,
      validPrs: active.filter(
        (pr) => exactDeclaredDependency(pr) !== undefined,
      ),
    };
  }
  return {
    suppressBranch: true,
    validPrs: declaring.filter(
      (pr) => exactDeclaredDependency(pr) !== undefined,
    ),
  };
}

/**
 * Drop a leading `origin/` so a base recorded from a remote-tracking ref names
 * the same branch as the upstream's PR head. Only the remote prefix is stripped:
 * a local branch legitimately contains slashes (`feat/lower`), so cutting at the
 * first slash would rename it.
 */
function shortBranchName(value: string): string {
  return value.startsWith('origin/') ? value.slice('origin/'.length) : value;
}

/**
 * The branch a session works on, whether it owns a worktree or a plain branch.
 * Both spellings name the same thing, so one index covers every pairing.
 */
function sessionBranchName(session: DaemonSessionSummary): string | undefined {
  return (
    trimmedBranch(session.worktree?.branch) ??
    trimmedBranch(session.branch?.name)
  );
}

/** The branch a session was cut from, worktree isolation or plain branch. */
function sessionBaseBranch(session: DaemonSessionSummary): string | undefined {
  return (
    trimmedBranch(session.worktree?.baseBranch) ??
    trimmedBranch(session.branch?.baseBranch)
  );
}

/**
 * The latest bound PR that names an upstream branch. The sidecar keeps
 * bindings in binding order (last = latest), and a session may hold several
 * unrelated PRs, so the newest one that actually carries a base wins. If that
 * base is published but its PR URL cannot be parsed, stop instead of reviving
 * an older binding's base.
 */
function latestPrBaseRef(
  session: DaemonSessionSummary,
  handoffs?: HandedOffPrIndex,
): { repo: string; base: string } | undefined {
  const prs = sessionPrs(session);
  for (let i = prs.length - 1; i >= 0; i -= 1) {
    const pr = prs[i]!;
    if (!isDelivery(pr) || handoffs?.isHandedOffPr(session, pr)) continue;
    if (hasUnsupportedBranchRef(pr.headRefName)) return undefined;
    const rawBase = pr.baseRefName;
    const base = trimmedBranch(rawBase);
    if (!base) {
      if (hasUnsupportedBranchRef(rawBase)) return undefined;
      continue;
    }
    const repo = prRepoKey(pr);
    if (repo === undefined) return undefined;
    return { repo, base };
  }
  return undefined;
}

function explicitUpstreamIds(session: DaemonSessionSummary): string[] {
  const value = session.dependsOnSessionIds;
  if (!Array.isArray(value)) return [];
  return value.filter(
    (id): id is string => typeof id === 'string' && id !== '',
  );
}

/** True when `to` is already an upstream ancestor of `from`. */
function reachesUpstream(
  from: string,
  to: string,
  upstreamOf: ReadonlyMap<string, readonly string[]>,
): boolean {
  if (from === to) return true;
  const seen = new Set<string>([from]);
  const queue = [from];
  while (queue.length > 0) {
    const current = queue.pop()!;
    for (const next of upstreamOf.get(current) ?? []) {
      if (next === to) return true;
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

/**
 * Bottom → top order of one acyclic group. Ties break on the caller's own
 * order, so sessions the evidence does not relate keep the position the
 * sidebar already gave them.
 */
function topologicalOrder(
  ids: readonly string[],
  upstreamOf: ReadonlyMap<string, readonly string[]>,
  downstreamOf: ReadonlyMap<string, readonly string[]>,
): string[] {
  const position = new Map(ids.map((id, index) => [id, index]));
  const remaining = new Map<string, number>();
  for (const id of ids) {
    remaining.set(
      id,
      (upstreamOf.get(id) ?? []).filter((up) => position.has(up)).length,
    );
  }
  const ready = ids.filter((id) => remaining.get(id) === 0);
  const ordered: string[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => position.get(a)! - position.get(b)!);
    const next = ready.shift()!;
    ordered.push(next);
    for (const down of downstreamOf.get(next) ?? []) {
      const left = remaining.get(down);
      if (left === undefined) continue;
      remaining.set(down, left - 1);
      if (left - 1 === 0) ready.push(down);
    }
  }
  // Every edge was accepted only after a reachability check, so the group is
  // acyclic and Kahn drains it. A partial order would mean a broken invariant;
  // appending the rest keeps the rows reachable instead of dropping them.
  if (ordered.length < ids.length) {
    const placed = new Set(ordered);
    for (const id of ids) if (!placed.has(id)) ordered.push(id);
  }
  return ordered;
}

interface HeadRefOwnerEntry {
  sessionId: string;
  workspaceCwd: string | undefined;
  prIdentity: string | undefined;
}

function selectCanonicalHeadOwners(
  entries: readonly HeadRefOwnerEntry[],
  downstreamWorkspace: string | undefined,
  deduplicateSamePrOwners: boolean,
): string[] {
  if (entries.length === 0) return [];
  if (!deduplicateSamePrOwners) {
    const unique: string[] = [];
    for (const entry of entries) {
      if (!unique.includes(entry.sessionId)) unique.push(entry.sessionId);
    }
    return unique;
  }
  // Collapse duplicate bindings of the exact same PR across sessions to one
  // deterministic owner (preferring the downstream's workspace, then lowest
  // session ID to match lifecycle resolution) so one PR never appears twice in
  // a stack, while keeping distinct PRs sharing a recycled branch name visible
  // so branch ambiguity stays observable in stack popovers.
  const samePrOwners = new Map<string, HeadRefOwnerEntry>();
  const unkeyedOwners: string[] = [];
  for (const entry of entries) {
    if (entry.prIdentity === undefined) {
      if (!unkeyedOwners.includes(entry.sessionId)) {
        unkeyedOwners.push(entry.sessionId);
      }
      continue;
    }
    const existing = samePrOwners.get(entry.prIdentity);
    if (!existing) {
      samePrOwners.set(entry.prIdentity, entry);
      continue;
    }
    const entrySameWs = entry.workspaceCwd === downstreamWorkspace;
    const existingSameWs = existing.workspaceCwd === downstreamWorkspace;
    if (
      (entrySameWs && !existingSameWs) ||
      (entrySameWs === existingSameWs && entry.sessionId < existing.sessionId)
    ) {
      samePrOwners.set(entry.prIdentity, entry);
    }
  }
  const selected: string[] = [];
  for (const entry of samePrOwners.values()) {
    if (!selected.includes(entry.sessionId)) selected.push(entry.sessionId);
  }
  for (const sessionId of unkeyedOwners) {
    if (!selected.includes(sessionId)) selected.push(sessionId);
  }
  return selected;
}

/** All PR, Git and explicit edges before the sidebar breaks cycles for display. */
export function collectStackCandidates(
  sessions: readonly DaemonSessionSummary[],
  options?: { deduplicateSamePrOwners?: boolean },
) {
  const deduplicateSamePrOwners = options?.deduplicateSamePrOwners ?? true;
  const rows = sessions.filter(isSessionRow);
  const handoffs = collectHandedOffPrs(rows);
  // Count all PR owners, but the ID-keyed graph cannot represent a reused ID
  // that belongs to different workspaces.
  const byId = new Map<string, DaemonSessionSummary | undefined>();
  for (const session of rows) {
    const id = session.sessionId;
    if (!byId.has(id)) {
      byId.set(id, session);
    } else {
      const existing = byId.get(id);
      if (existing && existing.workspaceCwd !== session.workspaceCwd) {
        byId.set(id, undefined);
      }
    }
  }

  // head ref (repo-qualified) and branch name → the sessions owning them.
  const prOwners = new Map<string, string[]>();
  const headRefOwners = new Map<string, HeadRefOwnerEntry[]>();
  const branchOwners = new Map<string, string[]>();
  const index = (
    map: Map<string, string[]>,
    key: string,
    sessionId: string,
  ): void => {
    const owners = map.get(key);
    if (!owners) map.set(key, [sessionId]);
    else if (!owners.includes(sessionId)) owners.push(sessionId);
  };
  for (const session of rows) {
    const branch = sessionBranchName(session);
    // Trunk is decided on the short name: `origin/HEAD` and any other
    // remote-qualified trunk spelling must be excluded too, or every session
    // cut from the trunk chains into one false stack.
    if (
      branch !== undefined &&
      !TRUNK_BRANCH_NAMES.has(shortBranchName(branch)) &&
      !handoffs.isHandedOffBranch(session, shortBranchName(branch))
    ) {
      // Branch names are repository-local, and one page can hold rows from
      // several workspaces; the workspace key keeps two checkouts that happen
      // to share a branch name out of each other's stack.
      index(
        branchOwners,
        `${session.workspaceCwd ?? ''}\u0000${shortBranchName(branch)}`,
        session.sessionId,
      );
    }
    for (const pr of sessionPrs(session)) {
      if (!isDelivery(pr) || handoffs.isHandedOffPr(session, pr)) continue;
      const head = trimmedBranch(pr.headRefName);
      if (!head) continue;
      const repo = prRepoKey(pr);
      if (repo === undefined) continue;
      const key = `${repo}\u0000${shortBranchName(head)}`;
      const prIdentity = prBindingIdentity(pr)?.url;
      const owners = headRefOwners.get(key);
      if (!owners) {
        headRefOwners.set(key, [
          {
            sessionId: session.sessionId,
            workspaceCwd: session.workspaceCwd,
            prIdentity,
          },
        ]);
      } else if (
        !owners.some(
          (entry) =>
            entry.sessionId === session.sessionId &&
            entry.workspaceCwd === session.workspaceCwd &&
            entry.prIdentity === prIdentity,
        )
      ) {
        owners.push({
          sessionId: session.sessionId,
          workspaceCwd: session.workspaceCwd,
          prIdentity,
        });
      }
    }
  }
  for (const session of rows) {
    if (!session.workspaceCwd) continue;
    for (const pr of sessionPrs(session)) {
      if (!isDelivery(pr) || handoffs.isHandedOffPr(session, pr)) continue;
      const identity = prBindingIdentity(pr);
      if (identity) {
        index(
          prOwners,
          `${session.workspaceCwd}\u0000${identity.url}`,
          session.sessionId,
        );
      }
    }
  }

  const candidates = new Map<string, StackEdge>();
  const offer = (edge: StackEdge): void => {
    if (!byId.get(edge.upstream) || !byId.get(edge.downstream)) return;
    const key = `${edge.downstream}\u0000${edge.upstream}`;
    const known = candidates.get(key);
    if (
      known === undefined ||
      RELATION_PRIORITY[edge.source] < RELATION_PRIORITY[known.source]
    ) {
      candidates.set(key, edge);
    }
  };
  for (const session of rows) {
    const downstream = session.sessionId;
    if (hasUnsupportedTargetRefs(session, handoffs)) continue;
    const declaration = explicitDeclarationPlan(session, handoffs);
    if (!declaration.suppressBranch) {
      const prBase = latestPrBaseRef(session, handoffs);
      if (
        prBase !== undefined &&
        !TRUNK_BRANCH_NAMES.has(shortBranchName(prBase.base))
      ) {
        const ownerEntries = (
          headRefOwners.get(
            `${prBase.repo}\u0000${shortBranchName(prBase.base)}`,
          ) ?? []
        ).filter((entry) => entry.sessionId !== downstream);
        for (const upstream of selectCanonicalHeadOwners(
          ownerEntries,
          session.workspaceCwd,
          deduplicateSamePrOwners,
        )) {
          offer({ upstream, downstream, source: 'pr-branch' });
        }
      }
      const baseBranch = sessionBaseBranch(session);
      // No trunk check here: the index above already refuses to own a trunk
      // branch, so a trunk base can never find an upstream.
      if (
        baseBranch !== undefined &&
        !handoffs.isHandedOffBaseBranch(session, shortBranchName(baseBranch))
      ) {
        const owners = (
          branchOwners.get(
            `${session.workspaceCwd ?? ''}\u0000${shortBranchName(baseBranch)}`,
          ) ?? []
        ).filter((id) => id !== downstream);
        if (deduplicateSamePrOwners && owners.length > 1) {
          const upstream = owners.reduce((best, id) => (id < best ? id : best));
          offer({ upstream, downstream, source: 'worktree-branch' });
        } else {
          for (const upstream of owners) {
            offer({ upstream, downstream, source: 'worktree-branch' });
          }
        }
      }
    }
    for (const pr of declaration.validPrs) {
      if (!isDelivery(pr) || !session.workspaceCwd) continue;
      const declared = exactDeclaredDependency(pr);
      if (!declared) continue;
      const key = `${session.workspaceCwd}\u0000${declared.refKey}`;
      const owners = prOwners.get(key);
      if (owners && owners.length === 1 && owners[0] !== downstream)
        offer({ upstream: owners[0]!, source: 'explicit', downstream });
    }
    for (const upstream of explicitUpstreamIds(session)) {
      // A declared dependency is only a stack edge inside one workspace, the
      // same scope `resolveStackUpstream` applies. Without this the pill shows
      // a cross-workspace stack the sync card cannot act on.
      if (byId.get(upstream)?.workspaceCwd !== session.workspaceCwd) continue;
      offer({ upstream, downstream, source: 'explicit' });
    }
  }

  return { byId, edges: [...candidates.values()] };
}

/**
 * Derives stacked-session relations from one workspace's session page.
 *
 * Three kinds of evidence produce an edge, strongest first: a PR whose base
 * branch is another session's PR head (same repository), a worktree or branch
 * cut from another session's branch, and an explicit dependency id. All of them
 * are collected — a session may legitimately build on two others — and an edge
 * that would close a cycle is dropped instead of hanging the traversal.
 *
 * Only sessions in a stack of two or more appear in the result.
 */
export function deriveSessionStacks(
  sessions: readonly DaemonSessionSummary[],
): Map<string, SessionStackInfo> {
  const rows = sessions.filter(isSessionRow);
  const { byId, edges } = collectStackCandidates(rows);
  const upstreamOf = new Map<string, string[]>();
  const downstreamOf = new Map<string, string[]>();
  // Equal-strength edges break ties by session id, not by catalog position:
  // contradictory evidence (A and B each declaring the other) must resolve to
  // the same direction on every page order, and a session with several
  // upstreams must list them in the same order, or the pill's jump target
  // changes as pages load.
  const orderedEdges = edges.sort(
    (a, b) =>
      RELATION_PRIORITY[a.source] - RELATION_PRIORITY[b.source] ||
      (a.downstream < b.downstream
        ? -1
        : a.downstream > b.downstream
          ? 1
          : 0) ||
      (a.upstream < b.upstream ? -1 : a.upstream > b.upstream ? 1 : 0),
  );
  for (const edge of orderedEdges) {
    // Adding downstream → upstream closes a cycle exactly when the upstream
    // already reaches the downstream. `reachesUpstream` also answers true for
    // a self-pair, so this one guard rejects self-edges too. Dropping the later
    // edge keeps the stronger evidence and the traversal bounded.
    if (reachesUpstream(edge.upstream, edge.downstream, upstreamOf)) continue;
    const ups = upstreamOf.get(edge.downstream) ?? [];
    ups.push(edge.upstream);
    upstreamOf.set(edge.downstream, ups);
    const downs = downstreamOf.get(edge.upstream) ?? [];
    downs.push(edge.downstream);
    downstreamOf.set(edge.upstream, downs);
  }

  const neighbours = new Map<string, string[]>();
  const link = (a: string, b: string): void => {
    const list = neighbours.get(a) ?? [];
    list.push(b);
    neighbours.set(a, list);
  };
  for (const [downstream, ups] of upstreamOf) {
    for (const upstream of ups) {
      link(downstream, upstream);
      link(upstream, downstream);
    }
  }

  const stacks = new Map<string, SessionStackInfo>();
  const visited = new Set<string>();
  for (const session of rows) {
    const start = session.sessionId;
    if (visited.has(start) || !neighbours.has(start)) continue;
    const members: string[] = [];
    const queue = [start];
    visited.add(start);
    while (queue.length > 0) {
      const current = queue.pop()!;
      members.push(current);
      for (const next of neighbours.get(current) ?? []) {
        if (visited.has(next)) continue;
        visited.add(next);
        queue.push(next);
      }
    }
    if (members.length < 2) continue;
    // Restore the page order so the tie-break inside the topological sort is
    // the sidebar's own, not the traversal's.
    const memberSet = new Set(members);
    const ordered: string[] = [];
    const orderedIds = new Set<string>();
    for (const s of rows) {
      if (!memberSet.has(s.sessionId) || orderedIds.has(s.sessionId)) continue;
      orderedIds.add(s.sessionId);
      ordered.push(s.sessionId);
    }
    const topo = topologicalOrder(ordered, upstreamOf, downstreamOf);
    const layerOf = new Map<string, number>();
    let layerCount = 0;
    for (const id of topo) {
      let layer = 1;
      for (const upstream of upstreamOf.get(id) ?? []) {
        const upstreamLayer = layerOf.get(upstream);
        if (upstreamLayer !== undefined && upstreamLayer + 1 > layer) {
          layer = upstreamLayer + 1;
        }
      }
      layerOf.set(id, layer);
      if (layer > layerCount) layerCount = layer;
    }
    const pageIndex = new Map(ordered.map((id, index) => [id, index]));
    const chain = [...topo].sort(
      (a, b) =>
        layerOf.get(a)! - layerOf.get(b)! ||
        pageIndex.get(a)! - pageIndex.get(b)!,
    );
    const stackMembers = chain.map((id) => byId.get(id)!);
    for (const id of chain) {
      stacks.set(id, {
        upstreamSessionIds: upstreamOf.get(id) ?? [],
        downstreamSessionIds: downstreamOf.get(id) ?? [],
        stackPosition: layerOf.get(id)!,
        stackSize: layerCount,
        stackChain: chain,
        stackMembers,
      });
    }
  }
  return stacks;
}

/**
 * Orders one parent's stacked children bottom → top, leaving every other child
 * at the exact index the page gave it. Returns the input array itself when
 * nothing moves, so a sidebar without stacks keeps its row identity.
 */
export function sortSessionStackSiblings(
  siblings: readonly DaemonSessionSummary[],
  stacks: ReadonlyMap<string, SessionStackInfo>,
): readonly DaemonSessionSummary[] {
  const present = new Set<string>();
  for (const sibling of siblings) {
    if (present.has(sibling.sessionId)) return siblings;
    present.add(sibling.sessionId);
  }
  const upstreamOf = new Map<string, readonly string[]>();
  const downstreamOf = new Map<string, string[]>();
  const slots: number[] = [];
  const participants: string[] = [];
  siblings.forEach((sibling, index) => {
    const stack = stacks.get(sibling.sessionId);
    if (!stack) return;
    const ups = stack.upstreamSessionIds.filter((id) => present.has(id));
    const downs = stack.downstreamSessionIds.filter((id) => present.has(id));
    // Only siblings the evidence actually relates inside this list move; a
    // stacked session whose whole chain lives elsewhere keeps its place.
    if (ups.length === 0 && downs.length === 0) return;
    slots.push(index);
    participants.push(sibling.sessionId);
    upstreamOf.set(sibling.sessionId, ups);
    for (const upstream of ups) {
      const list = downstreamOf.get(upstream) ?? [];
      list.push(sibling.sessionId);
      downstreamOf.set(upstream, list);
    }
  });
  if (slots.length === 0) return siblings;
  const order = topologicalOrder(participants, upstreamOf, downstreamOf);
  const byId = new Map(siblings.map((s) => [s.sessionId, s]));
  const sorted = [...siblings];
  order.forEach((id, index) => {
    sorted[slots[index]!] = byId.get(id)!;
  });
  return sorted.every((s, i) => s === siblings[i]) ? siblings : sorted;
}
