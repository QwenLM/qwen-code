/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const SAFE_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const HEX_COMMIT_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const WORKSPACE_ID_PATTERN = /^pw_[a-f0-9]{16}$/;
const MAX_BLOCKERS = 32;
const MAX_BRANCHES = 256;
const MAX_SUGGESTED_PARENTS = 64;

export type ManagedWorktreePayload =
  | { readonly operation: 'inspect' }
  | { readonly operation: 'preflightRemove' }
  | {
      readonly operation: 'create';
      readonly branchName: string;
      readonly baseRef?: string;
      readonly existingBranch?: boolean;
      readonly displayName?: string;
      readonly isolationClass?: 'session' | 'workspace';
      readonly parentPath?: string;
      readonly idempotencyKey?: string;
    }
  | {
      readonly operation: 'remove';
      readonly force?: boolean;
      readonly deleteBranch?: boolean;
      readonly forceDeleteBranch?: boolean;
    };

export interface ProjectedWorktreeBlocker {
  readonly code: string;
  readonly overridable: boolean;
  readonly message: string;
}

export interface ProjectedWorktreePreflight {
  readonly isLinkedWorktree: boolean;
  readonly canonicalRoot: string;
  readonly branch: string | null;
  readonly canRemove: boolean;
  readonly forceOverridable: boolean;
  readonly blockers: readonly ProjectedWorktreeBlocker[];
  readonly dirtyCount: number;
  readonly untrackedCount: number;
  readonly unpushedCount: number;
  readonly alreadyRemoved?: boolean;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isValidBoundedText(
  value: unknown,
  maxLen: number,
  forbidLeadingDash = false,
): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= maxLen &&
    !hasControlChars(value) &&
    (!forbidLeadingDash || !value.startsWith('-'))
  );
}

function isHostPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 4096 &&
    !hasControlChars(value) &&
    /^(?:\/|[A-Za-z]:[\\/])/.test(value)
  );
}

export function parseManagedWorktreePayload(
  input?: Record<string, unknown>,
): ManagedWorktreePayload | null {
  if (!input || Array.isArray(input)) {
    return null;
  }
  const operation = input['operation'];
  if (operation === 'inspect' || operation === 'preflightRemove') {
    return { operation };
  }
  if (operation === 'create') {
    const branchName = input['branchName'];
    if (!isValidBoundedText(branchName, 256, true)) {
      return null;
    }
    const baseRef = input['baseRef'];
    if (baseRef !== undefined && !isValidBoundedText(baseRef, 256, true)) {
      return null;
    }
    const existingBranch = input['existingBranch'];
    if (existingBranch !== undefined && typeof existingBranch !== 'boolean') {
      return null;
    }
    const displayName = input['displayName'];
    if (displayName !== undefined && !isValidBoundedText(displayName, 128)) {
      return null;
    }
    const isolationClass = input['isolationClass'];
    if (
      isolationClass !== undefined &&
      isolationClass !== 'session' &&
      isolationClass !== 'workspace'
    ) {
      return null;
    }
    const parentPath = input['parentPath'];
    if (parentPath !== undefined && !isValidBoundedText(parentPath, 1024)) {
      return null;
    }
    const idempotencyKey = input['idempotencyKey'];
    if (
      idempotencyKey !== undefined &&
      !isValidBoundedText(idempotencyKey, 128)
    ) {
      return null;
    }
    return {
      operation: 'create',
      branchName,
      ...(baseRef !== undefined ? { baseRef } : {}),
      ...(existingBranch !== undefined ? { existingBranch } : {}),
      ...(displayName !== undefined ? { displayName: displayName.trim() } : {}),
      ...(isolationClass !== undefined ? { isolationClass } : {}),
      ...(parentPath !== undefined ? { parentPath } : {}),
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    };
  }
  if (operation === 'remove') {
    const force = input['force'];
    const deleteBranch = input['deleteBranch'];
    const forceDeleteBranch = input['forceDeleteBranch'];
    if (
      (force !== undefined && typeof force !== 'boolean') ||
      (deleteBranch !== undefined && typeof deleteBranch !== 'boolean') ||
      (forceDeleteBranch !== undefined &&
        typeof forceDeleteBranch !== 'boolean')
    ) {
      return null;
    }
    return {
      operation: 'remove',
      ...(force !== undefined ? { force } : {}),
      ...(deleteBranch !== undefined ? { deleteBranch } : {}),
      ...(forceDeleteBranch !== undefined ? { forceDeleteBranch } : {}),
    };
  }
  return null;
}

function projectStrictBlockers(raw: unknown): ProjectedWorktreeBlocker[] {
  if (!Array.isArray(raw) || raw.length > MAX_BLOCKERS) {
    throw new Error('Invalid worktree preflight blockers');
  }
  const out: ProjectedWorktreeBlocker[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Invalid worktree preflight blocker');
    }
    const obj = item as Record<string, unknown>;
    if (
      typeof obj['code'] !== 'string' ||
      !SAFE_CODE_PATTERN.test(obj['code']) ||
      typeof obj['overridable'] !== 'boolean' ||
      typeof obj['message'] !== 'string' ||
      obj['message'].length === 0 ||
      obj['message'].length > 512 ||
      hasControlChars(obj['message'])
    ) {
      throw new Error('Invalid worktree preflight blocker');
    }
    out.push({
      code: obj['code'],
      overridable: obj['overridable'],
      message: obj['message'],
    });
  }
  return out;
}

function projectBlockers(raw: unknown): ProjectedWorktreeBlocker[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: ProjectedWorktreeBlocker[] = [];
  for (const item of raw) {
    if (out.length >= MAX_BLOCKERS) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (
      typeof obj['code'] === 'string' &&
      SAFE_CODE_PATTERN.test(obj['code']) &&
      typeof obj['overridable'] === 'boolean' &&
      typeof obj['message'] === 'string' &&
      obj['message'].length <= 512 &&
      !hasControlChars(obj['message'])
    ) {
      out.push({
        code: obj['code'],
        overridable: obj['overridable'],
        message: obj['message'],
      });
    }
  }
  return out;
}

function projectStringArray(
  raw: unknown,
  maxItems: number,
  maxLen: number,
): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= maxItems) break;
    if (
      typeof item === 'string' &&
      item.length > 0 &&
      item.length <= maxLen &&
      !hasControlChars(item)
    ) {
      out.push(item);
    }
  }
  return out;
}

function requireCount(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    throw new Error('Invalid worktree count');
  }
  return raw;
}

export function projectWorktreeInspectResult(
  result: Record<string, unknown>,
): Record<string, unknown> {
  const {
    isGitRepo,
    isLinkedWorktree,
    mainRepoRoot,
    currentBranch,
    defaultTargetParent,
    canCreate,
  } = result;
  if (
    typeof isGitRepo !== 'boolean' ||
    typeof isLinkedWorktree !== 'boolean' ||
    typeof canCreate !== 'boolean' ||
    (mainRepoRoot !== null && !isHostPath(mainRepoRoot)) ||
    (currentBranch !== null && !isValidBoundedText(currentBranch, 256)) ||
    (defaultTargetParent !== null && !isHostPath(defaultTargetParent))
  ) {
    throw new Error('Invalid worktree inspect response');
  }
  const createBlocker =
    typeof result['createBlocker'] === 'string' &&
    SAFE_CODE_PATTERN.test(result['createBlocker'])
      ? result['createBlocker']
      : undefined;
  const parentDir = isHostPath(result['parentDir'])
    ? result['parentDir']
    : undefined;
  const hint =
    typeof result['hint'] === 'string' &&
    result['hint'].length > 0 &&
    result['hint'].length <= 1200 &&
    !hasControlChars(result['hint'])
      ? result['hint']
      : undefined;
  return {
    isGitRepo,
    isLinkedWorktree,
    mainRepoRoot,
    currentBranch,
    branches: projectStringArray(result['branches'], MAX_BRANCHES, 256),
    defaultTargetParent,
    canCreate,
    ...(createBlocker ? { createBlocker } : {}),
    ...(parentDir ? { parentDir } : {}),
    ...(hint ? { hint } : {}),
    suggestedParents: projectStringArray(
      result['suggestedParents'],
      MAX_SUGGESTED_PARENTS,
      1024,
    ),
  };
}

export function projectWorktreePreflightResult(
  result: Record<string, unknown>,
): ProjectedWorktreePreflight {
  const {
    isLinkedWorktree,
    canonicalRoot,
    branch,
    canRemove,
    forceOverridable,
  } = result;
  if (
    typeof isLinkedWorktree !== 'boolean' ||
    !isHostPath(canonicalRoot) ||
    (branch !== null && !isValidBoundedText(branch, 256)) ||
    typeof canRemove !== 'boolean' ||
    typeof forceOverridable !== 'boolean'
  ) {
    throw new Error('Invalid worktree preflight response');
  }
  return {
    isLinkedWorktree,
    canonicalRoot,
    branch,
    canRemove,
    forceOverridable,
    blockers: projectStrictBlockers(result['blockers']),
    dirtyCount: requireCount(result['dirtyCount']),
    untrackedCount: requireCount(result['untrackedCount']),
    unpushedCount: requireCount(result['unpushedCount']),
    ...(result['alreadyRemoved'] === true ? { alreadyRemoved: true } : {}),
  };
}

export function projectWorktreeRemoveResult(
  result: Record<string, unknown>,
): Record<string, unknown> {
  if (
    result['ok'] !== true ||
    result['worktreeRemoved'] !== true ||
    typeof result['branchDeleted'] !== 'boolean'
  ) {
    throw new Error('Invalid worktree remove response');
  }
  const branchDeleteReason =
    typeof result['branchDeleteReason'] === 'string' &&
    SAFE_CODE_PATTERN.test(result['branchDeleteReason'])
      ? result['branchDeleteReason']
      : undefined;
  return {
    ok: true,
    worktreeRemoved: true,
    branchDeleted: result['branchDeleted'],
    ...(result['alreadyRemoved'] === true ? { alreadyRemoved: true } : {}),
    ...(branchDeleteReason ? { branchDeleteReason } : {}),
  };
}

export function validateWorktreeCreateEnvelope(
  result: Record<string, unknown>,
  expectedSourceWorkspaceId: string,
): {
  rawWorkspace: unknown;
  branch: string;
  baseCommit: string;
  sourceWorkspaceId: string;
} {
  const branch = result['branch'];
  const baseCommit = result['baseCommit'];
  const sourceWorkspaceId = result['sourceWorkspaceId'];
  if (
    !isValidBoundedText(branch, 256) ||
    typeof baseCommit !== 'string' ||
    !HEX_COMMIT_PATTERN.test(baseCommit) ||
    typeof sourceWorkspaceId !== 'string' ||
    !WORKSPACE_ID_PATTERN.test(sourceWorkspaceId) ||
    sourceWorkspaceId !== expectedSourceWorkspaceId
  ) {
    throw new Error('Invalid worktree create response');
  }
  return {
    rawWorkspace: result['workspace'],
    branch,
    baseCommit,
    sourceWorkspaceId,
  };
}

export function projectSafeWorktreeError(
  rawBody: unknown,
  managementToken?: string,
): {
  code: string;
  message: string;
  details?: Record<string, unknown>;
} {
  const safeTokenCheck = (value: string): boolean =>
    !managementToken || !value.includes(managementToken);
  const fallback = {
    code: 'worker_gateway_request_failed',
    message: 'Worker Gateway request failed',
  };
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return fallback;
  }
  const record = rawBody as Record<string, unknown>;
  const errObj =
    record['error'] &&
    typeof record['error'] === 'object' &&
    !Array.isArray(record['error'])
      ? (record['error'] as Record<string, unknown>)
      : record;
  const rawCode =
    typeof errObj['code'] === 'string'
      ? errObj['code']
      : typeof record['error'] === 'string'
        ? record['error']
        : null;
  const code =
    rawCode && SAFE_CODE_PATTERN.test(rawCode) && safeTokenCheck(rawCode)
      ? rawCode
      : fallback.code;
  const rawMessage = errObj['message'];
  const message =
    typeof rawMessage === 'string' &&
    rawMessage.length > 0 &&
    rawMessage.length <= 512 &&
    !hasControlChars(rawMessage) &&
    safeTokenCheck(rawMessage)
      ? rawMessage
      : fallback.message;

  const rawDetails =
    errObj['details'] &&
    typeof errObj['details'] === 'object' &&
    !Array.isArray(errObj['details'])
      ? (errObj['details'] as Record<string, unknown>)
      : null;
  if (!rawDetails) {
    return { code, message };
  }
  const details: Record<string, unknown> = {};
  const blockers = projectBlockers(rawDetails['blockers']).filter((b) =>
    safeTokenCheck(b.message),
  );
  if (blockers.length > 0) {
    details['blockers'] = blockers;
  }
  if (Array.isArray(rawDetails['suggestedParents'])) {
    details['suggestedParents'] = projectStringArray(
      rawDetails['suggestedParents'],
      MAX_SUGGESTED_PARENTS,
      1024,
    ).filter(safeTokenCheck);
  }
  if (
    isHostPath(rawDetails['parentDir']) &&
    safeTokenCheck(rawDetails['parentDir'])
  ) {
    details['parentDir'] = rawDetails['parentDir'];
  }
  if (
    typeof rawDetails['hint'] === 'string' &&
    rawDetails['hint'].length > 0 &&
    rawDetails['hint'].length <= 1200 &&
    !hasControlChars(rawDetails['hint']) &&
    safeTokenCheck(rawDetails['hint'])
  ) {
    details['hint'] = rawDetails['hint'];
  }
  for (const key of [
    'dirtyCount',
    'untrackedCount',
    'unpushedCount',
  ] as const) {
    const val = rawDetails[key];
    if (typeof val === 'number' && Number.isSafeInteger(val) && val >= 0) {
      details[key] = val;
    }
  }
  if (
    rawDetails['compensation'] === 'cleaned' ||
    rawDetails['compensation'] === 'failed'
  ) {
    details['compensation'] = rawDetails['compensation'];
  }
  return Object.keys(details).length > 0
    ? { code, message, details }
    : { code, message };
}

export function findRemoveBlockingError(
  preflight: ProjectedWorktreePreflight,
  force: boolean,
): {
  code: string;
  message: string;
  details: Record<string, unknown>;
} | null {
  const nonOverridable = preflight.blockers.find((b) => !b.overridable);
  if (
    !preflight.isLinkedWorktree ||
    nonOverridable ||
    (!preflight.canRemove && !preflight.forceOverridable)
  ) {
    const blocker = nonOverridable ?? {
      code: preflight.isLinkedWorktree
        ? 'worktree_remove_blocked'
        : 'worktree_not_linked',
      overridable: false,
      message: preflight.isLinkedWorktree
        ? 'Worktree removal is blocked by a non-overridable guard.'
        : 'Workspace is not a removable linked Git worktree.',
    };
    return {
      code: blocker.code,
      message: blocker.message,
      details: {
        blockers: preflight.blockers,
        dirtyCount: preflight.dirtyCount,
        untrackedCount: preflight.untrackedCount,
        unpushedCount: preflight.unpushedCount,
      },
    };
  }
  if ((!preflight.canRemove || preflight.blockers.length > 0) && !force) {
    const first = preflight.blockers[0] ?? {
      code: 'worktree_remove_blocked',
      overridable: true,
      message: 'Worktree removal requires explicit force confirmation.',
    };
    return {
      code: first.code,
      message: first.message,
      details: {
        blockers: preflight.blockers,
        dirtyCount: preflight.dirtyCount,
        untrackedCount: preflight.untrackedCount,
        unpushedCount: preflight.unpushedCount,
      },
    };
  }
  return null;
}
