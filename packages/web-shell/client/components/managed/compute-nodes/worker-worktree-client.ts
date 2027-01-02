/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { escapeShellPath } from '../../../hooks/shell-path-escape';
import type {
  PersonalWorkspaceRecord,
  WorkspaceIsolationClass,
} from './worker-gateway-client';

export const WORKTREE_CAPABILITY = 'workspace/worktree/1';
const WORKTREE_CONTAINER_DIR = '.qwen-worker-worktrees';
const MAX_REF_LENGTH = 256;
// Must exceed the Serve gateway call budget (60s) plus its Java confirmation
// and capability sync, or the client can abort before learning a create bound.
export const WORKTREE_REQUEST_TIMEOUT_MS = 120_000;

export interface WorktreeBlockerInfo {
  readonly code: string;
  readonly overridable: boolean;
  readonly message: string;
}

export interface WorktreeInspectResult {
  readonly isGitRepo: boolean;
  readonly isLinkedWorktree: boolean;
  readonly mainRepoRoot: string | null;
  readonly currentBranch: string | null;
  readonly branches: readonly string[];
  readonly defaultTargetParent: string | null;
  readonly canCreate: boolean;
  readonly createBlocker?: string;
  readonly parentDir?: string;
  readonly hint?: string;
  readonly suggestedParents: readonly string[];
}

export interface WorktreeCreateRequest {
  readonly branchName: string;
  readonly baseRef?: string;
  readonly existingBranch?: boolean;
  readonly displayName?: string;
  readonly isolationClass?: WorkspaceIsolationClass;
  readonly parentPath?: string;
  readonly idempotencyKey?: string;
}

export interface WorktreeCreateResult {
  readonly workspace: PersonalWorkspaceRecord;
  readonly branch: string;
  readonly baseCommit: string;
  readonly sourceWorkspaceId: string;
}

export interface WorktreePreflightRemoveResult {
  readonly isLinkedWorktree: boolean;
  readonly canonicalRoot: string;
  readonly branch: string | null;
  readonly supportsExpectedBranch?: boolean;
  readonly canRemove: boolean;
  readonly forceOverridable: boolean;
  readonly blockers: readonly WorktreeBlockerInfo[];
  readonly dirtyCount: number;
  readonly untrackedCount: number;
  readonly unpushedCount: number;
  readonly ignoredCount?: number;
  readonly scanComplete?: boolean;
  readonly workspaceUnbound?: true;
  readonly alreadyRemoved?: boolean;
}

export type WorktreeRemoveRequest = { readonly force?: boolean } & (
  | {
      readonly deleteBranch?: false;
      readonly expectedBranch?: never;
      readonly forceDeleteBranch?: false;
    }
  | {
      readonly deleteBranch: true;
      readonly expectedBranch: string;
      readonly forceDeleteBranch?: boolean;
    }
);

export interface WorktreeRemoveResult {
  readonly ok: true;
  readonly worktreeRemoved?: true;
  readonly workspaceUnbound?: true;
  readonly branchDeleted: boolean;
  readonly alreadyRemoved?: boolean;
  readonly branchDeleteReason?: string;
}

export interface WorkerWorktreeClient {
  inspectWorktree(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<WorktreeInspectResult>;
  createWorktree(
    workspaceId: string,
    request: WorktreeCreateRequest,
    signal?: AbortSignal,
  ): Promise<WorktreeCreateResult>;
  preflightRemoveWorktree(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<WorktreePreflightRemoveResult>;
  removeWorktree(
    workspaceId: string,
    request?: WorktreeRemoveRequest,
    signal?: AbortSignal,
  ): Promise<WorktreeRemoveResult>;
}

export interface WorktreeErrorDetails {
  readonly parentDir?: string;
  readonly hint?: string;
  readonly suggestedParents?: readonly string[];
  readonly blockers?: readonly WorktreeBlockerInfo[];
  readonly dirtyCount?: number;
  readonly untrackedCount?: number;
  readonly unpushedCount?: number;
  readonly ignoredCount?: number;
  readonly scanComplete?: boolean;
  readonly workspaceBound?: true;
  readonly compensation?: 'cleaned' | 'failed' | 'retained';
  readonly canonicalRoot?: string;
  readonly workspaceUnbound?: true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function readStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is string =>
      typeof item === 'string' && item.length > 0 && !hasControlChars(item),
  );
}

function readBlockers(
  value: unknown,
  strict: boolean,
  invalid: (message: string) => Error,
): WorktreeBlockerInfo[] {
  if (!Array.isArray(value)) {
    if (strict) throw invalid('Worker gateway returned invalid blockers.');
    return [];
  }
  const out: WorktreeBlockerInfo[] = [];
  for (const item of value) {
    if (
      !isRecord(item) ||
      typeof item['code'] !== 'string' ||
      !item['code'] ||
      typeof item['overridable'] !== 'boolean' ||
      typeof item['message'] !== 'string' ||
      !item['message']
    ) {
      if (strict) {
        throw invalid('Worker gateway returned an invalid worktree blocker.');
      }
      continue;
    }
    out.push({
      code: item['code'],
      overridable: item['overridable'],
      message: item['message'],
    });
  }
  return out;
}

export function parseWorktreeInspectResult(
  raw: unknown,
  invalid: (message: string) => Error = (message) => new Error(message),
): WorktreeInspectResult {
  if (!isRecord(raw)) {
    throw invalid('Worker gateway returned an invalid worktree inspect reply.');
  }
  const {
    isGitRepo,
    isLinkedWorktree,
    mainRepoRoot,
    currentBranch,
    defaultTargetParent,
    canCreate,
  } = raw;
  if (
    typeof isGitRepo !== 'boolean' ||
    typeof isLinkedWorktree !== 'boolean' ||
    typeof canCreate !== 'boolean' ||
    (mainRepoRoot !== null &&
      (typeof mainRepoRoot !== 'string' || !mainRepoRoot)) ||
    (currentBranch !== null &&
      (typeof currentBranch !== 'string' || !currentBranch)) ||
    (defaultTargetParent !== null &&
      (typeof defaultTargetParent !== 'string' || !defaultTargetParent))
  ) {
    throw invalid('Worker gateway returned an invalid worktree inspect reply.');
  }
  const createBlocker =
    typeof raw['createBlocker'] === 'string' && raw['createBlocker']
      ? raw['createBlocker']
      : undefined;
  const parentDir =
    typeof raw['parentDir'] === 'string' && raw['parentDir']
      ? raw['parentDir']
      : undefined;
  const hint =
    typeof raw['hint'] === 'string' && raw['hint'] ? raw['hint'] : undefined;
  return {
    isGitRepo,
    isLinkedWorktree,
    mainRepoRoot,
    currentBranch,
    branches: readStringList(raw['branches']),
    defaultTargetParent,
    canCreate,
    ...(createBlocker ? { createBlocker } : {}),
    ...(parentDir ? { parentDir } : {}),
    ...(hint ? { hint } : {}),
    suggestedParents: readStringList(raw['suggestedParents']),
  };
}

export function parseWorktreeCreateResult(
  raw: unknown,
  invalid: (message: string) => Error = (message) => new Error(message),
): WorktreeCreateResult {
  if (!isRecord(raw)) {
    throw invalid('Worker gateway returned an invalid worktree create reply.');
  }
  const workspace = raw['workspace'];
  const branch = raw['branch'];
  const baseCommit = raw['baseCommit'];
  const sourceWorkspaceId = raw['sourceWorkspaceId'];
  if (
    !isRecord(workspace) ||
    typeof workspace['workspaceId'] !== 'string' ||
    !workspace['workspaceId'] ||
    typeof workspace['nodeId'] !== 'string' ||
    !workspace['nodeId'] ||
    typeof workspace['canonicalRoot'] !== 'string' ||
    !workspace['canonicalRoot'] ||
    typeof workspace['displayName'] !== 'string' ||
    !workspace['displayName'] ||
    typeof branch !== 'string' ||
    !branch ||
    typeof baseCommit !== 'string' ||
    !baseCommit ||
    typeof sourceWorkspaceId !== 'string' ||
    !sourceWorkspaceId
  ) {
    throw invalid('Worker gateway returned an invalid worktree create reply.');
  }
  return {
    workspace: workspace as unknown as PersonalWorkspaceRecord,
    branch,
    baseCommit,
    sourceWorkspaceId,
  };
}

export function parseWorktreePreflightRemoveResult(
  raw: unknown,
  invalid: (message: string) => Error = (message) => new Error(message),
): WorktreePreflightRemoveResult {
  if (!isRecord(raw)) {
    throw invalid(
      'Worker gateway returned an invalid worktree preflight reply.',
    );
  }
  const {
    isLinkedWorktree,
    canonicalRoot,
    branch,
    canRemove,
    forceOverridable,
    dirtyCount,
    untrackedCount,
    unpushedCount,
  } = raw;
  if (
    typeof isLinkedWorktree !== 'boolean' ||
    typeof canonicalRoot !== 'string' ||
    !canonicalRoot ||
    (branch !== null && (typeof branch !== 'string' || !branch)) ||
    typeof canRemove !== 'boolean' ||
    typeof forceOverridable !== 'boolean' ||
    !isNonNegativeSafeInt(dirtyCount) ||
    !isNonNegativeSafeInt(untrackedCount) ||
    !isNonNegativeSafeInt(unpushedCount) ||
    (raw['ignoredCount'] !== undefined &&
      !isNonNegativeSafeInt(raw['ignoredCount'])) ||
    (raw['scanComplete'] !== undefined &&
      typeof raw['scanComplete'] !== 'boolean')
  ) {
    throw invalid(
      'Worker gateway returned an invalid worktree preflight reply.',
    );
  }
  const blockers = readBlockers(raw['blockers'], true, invalid);
  return {
    isLinkedWorktree,
    canonicalRoot,
    branch,
    canRemove,
    forceOverridable,
    blockers,
    dirtyCount,
    untrackedCount,
    unpushedCount,
    ...(raw['supportsExpectedBranch'] === true
      ? { supportsExpectedBranch: true }
      : {}),
    ignoredCount: raw['ignoredCount'],
    scanComplete: raw['scanComplete'],
    ...(raw['workspaceUnbound'] === true ? { workspaceUnbound: true } : {}),
    ...(raw['alreadyRemoved'] === true ? { alreadyRemoved: true } : {}),
  };
}

export function parseWorktreeRemoveResult(
  raw: unknown,
  invalid: (message: string) => Error = (message) => new Error(message),
): WorktreeRemoveResult {
  if (
    !isRecord(raw) ||
    raw['ok'] !== true ||
    (raw['alreadyRemoved'] !== undefined &&
      typeof raw['alreadyRemoved'] !== 'boolean') ||
    (raw['alreadyRemoved'] === true
      ? raw['branchDeleted'] !== false
      : raw['worktreeRemoved'] !== true) ||
    typeof raw['branchDeleted'] !== 'boolean'
  ) {
    throw invalid('Worker gateway returned an invalid worktree remove reply.');
  }
  const branchDeleteReason =
    typeof raw['branchDeleteReason'] === 'string' && raw['branchDeleteReason']
      ? raw['branchDeleteReason']
      : undefined;
  return {
    ok: true,
    ...(raw['workspaceUnbound'] === true ? { workspaceUnbound: true } : {}),
    branchDeleted: raw['branchDeleted'],
    ...(raw['alreadyRemoved'] === true
      ? { alreadyRemoved: true }
      : { worktreeRemoved: true }),
    ...(branchDeleteReason ? { branchDeleteReason } : {}),
  };
}

export function createWorkerWorktreeMethods(options: {
  readonly postWorktree: (
    workspaceId: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  readonly invalidResponse: (message: string) => Error;
}): WorkerWorktreeClient {
  const { postWorktree, invalidResponse } = options;
  return {
    async inspectWorktree(workspaceId, signal) {
      const result = await postWorktree(
        workspaceId,
        { operation: 'inspect' },
        signal,
      );
      return parseWorktreeInspectResult(result, invalidResponse);
    },

    async createWorktree(workspaceId, request, signal) {
      const body: Record<string, unknown> = {
        operation: 'create',
        branchName: request.branchName.trim(),
      };
      const baseRef = request.baseRef?.trim();
      if (baseRef) body['baseRef'] = baseRef;
      if (request.existingBranch === true) body['existingBranch'] = true;
      const displayName = request.displayName?.trim();
      if (displayName) body['displayName'] = displayName;
      if (request.isolationClass)
        body['isolationClass'] = request.isolationClass;
      const parentPath = request.parentPath?.trim();
      if (parentPath) body['parentPath'] = parentPath;
      const idempotencyKey = request.idempotencyKey?.trim();
      if (idempotencyKey) body['idempotencyKey'] = idempotencyKey;
      const result = await postWorktree(workspaceId, body, signal);
      return parseWorktreeCreateResult(result, invalidResponse);
    },

    async preflightRemoveWorktree(workspaceId, signal) {
      const result = await postWorktree(
        workspaceId,
        { operation: 'preflightRemove' },
        signal,
      );
      return parseWorktreePreflightRemoveResult(result, invalidResponse);
    },

    async removeWorktree(workspaceId, request = {}, signal) {
      const body: Record<string, unknown> = { operation: 'remove' };
      if (request.force !== undefined) body['force'] = request.force;
      if (request.deleteBranch === true) {
        if (!isValidWorktreeBranchName(request.expectedBranch)) {
          throw new Error('Invalid worktree branch confirmation.');
        }
        body['deleteBranch'] = true;
        body['expectedBranch'] = request.expectedBranch;
        body['forceDeleteBranch'] = request.forceDeleteBranch === true;
      }
      const result = await postWorktree(workspaceId, body, signal);
      return parseWorktreeRemoveResult(result, invalidResponse);
    },
  };
}

export async function withWorktreeTimeout<T>(
  parent: AbortSignal | undefined,
  request: (signal: AbortSignal) => Promise<T>,
  timeoutMs = WORKTREE_REQUEST_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  parent?.throwIfAborted();
  parent?.addEventListener('abort', abort, { once: true });
  const timeout = globalThis.setTimeout(() => {
    controller.abort(
      new DOMException('Worktree request timed out', 'TimeoutError'),
    );
  }, timeoutMs);
  const { signal } = controller;
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      }),
      request(signal),
    ]);
  } finally {
    globalThis.clearTimeout(timeout);
    parent?.removeEventListener('abort', abort);
  }
}

function isSafeRefChars(value: string): boolean {
  if (
    !value ||
    value.length > MAX_REF_LENGTH ||
    value !== value.trim() ||
    value.startsWith('-') ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.endsWith('.') ||
    value.endsWith('.lock') ||
    value.includes('..') ||
    value.includes('//') ||
    value.includes('/.') ||
    value.includes('@{') ||
    value.includes('\\') ||
    hasControlChars(value) ||
    /[\s~^:?*[\]]/.test(value)
  ) {
    return false;
  }
  for (const segment of value.split('/')) {
    if (
      !segment ||
      segment.startsWith('.') ||
      segment.endsWith('.') ||
      segment.endsWith('.lock')
    ) {
      return false;
    }
  }
  return true;
}

export function isValidWorktreeBranchName(value: string): boolean {
  return value !== 'HEAD' && isSafeRefChars(value);
}

export function isValidWorktreeBaseRef(value: string): boolean {
  return value === 'HEAD' || isSafeRefChars(value);
}

function sanitizeSegment(
  raw: string,
  fallback: string,
  maxLen: number,
): string {
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/[-.]+$/, '')
    .slice(0, maxLen)
    .replace(/[-.]+$/, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(cleaned) ? cleaned : fallback;
}

function hostBasename(hostPath: string): string {
  const trimmed = hostPath.replace(/[/\\]+$/, '');
  const parts = trimmed.split(/[/\\]/);
  return parts[parts.length - 1] ?? 'repo';
}

export function formatWorktreeTargetPathPreview(
  targetParent: string | null | undefined,
  mainRepoRoot: string | null | undefined,
  branchName: string,
  branchWord = 'branch',
): string | null {
  const parent = targetParent?.trim();
  const repo = mainRepoRoot?.trim();
  if (!parent || !repo) return null;
  const sep = parent.includes('\\') && !parent.includes('/') ? '\\' : '/';
  const normalizedParent = parent.replace(/[/\\]+$/, '') || sep;
  const repoSlug = sanitizeSegment(hostBasename(repo), 'repo', 64);
  const trimmedBranch = branchName.trim();
  const dirSlug = trimmedBranch
    ? sanitizeSegment(trimmedBranch, 'wt', 48)
    : `<${branchWord}>`;
  const prefix = normalizedParent === sep ? sep : `${normalizedParent}${sep}`;
  return `${prefix}${WORKTREE_CONTAINER_DIR}${sep}${repoSlug}${sep}${dirSlug}`;
}

export function buildAddRootCommand(parentDir: string | undefined): string {
  if (!parentDir || hasControlChars(parentDir)) return '';
  const shell = /^[a-z]:[\\/]/i.test(parentDir) ? 'powershell' : 'bash';
  return `qwen worker roots add ${escapeShellPath(parentDir, shell)}`;
}

export function extractWorktreeErrorDetails(
  details: Readonly<Record<string, unknown>> | undefined,
): WorktreeErrorDetails {
  if (!details) return {};
  const blockers = readBlockers(
    details['blockers'],
    false,
    (message) => new Error(message),
  );
  const suggestedParents = Array.isArray(details['suggestedParents'])
    ? readStringList(details['suggestedParents'])
    : undefined;
  const parentDir =
    typeof details['parentDir'] === 'string' && details['parentDir']
      ? details['parentDir']
      : undefined;
  const hint =
    typeof details['hint'] === 'string' && details['hint']
      ? details['hint']
      : undefined;
  const dirtyCount = isNonNegativeSafeInt(details['dirtyCount'])
    ? details['dirtyCount']
    : undefined;
  const untrackedCount = isNonNegativeSafeInt(details['untrackedCount'])
    ? details['untrackedCount']
    : undefined;
  const unpushedCount = isNonNegativeSafeInt(details['unpushedCount'])
    ? details['unpushedCount']
    : undefined;
  const compensation =
    details['compensation'] === 'cleaned' ||
    details['compensation'] === 'failed' ||
    details['compensation'] === 'retained'
      ? details['compensation']
      : undefined;
  const canonicalRoot = details['canonicalRoot'];
  const ignoredCount = details['ignoredCount'];
  const scanComplete = details['scanComplete'];
  return {
    ...(parentDir ? { parentDir } : {}),
    ...(hint ? { hint } : {}),
    ...(suggestedParents ? { suggestedParents } : {}),
    ...(blockers.length > 0 ? { blockers } : {}),
    ...(dirtyCount !== undefined ? { dirtyCount } : {}),
    ...(untrackedCount !== undefined ? { untrackedCount } : {}),
    ...(unpushedCount !== undefined ? { unpushedCount } : {}),
    ...(compensation ? { compensation } : {}),
    ...(typeof canonicalRoot === 'string' && canonicalRoot
      ? { canonicalRoot }
      : {}),
    ...(isNonNegativeSafeInt(ignoredCount) ? { ignoredCount } : {}),
    ...(typeof scanComplete === 'boolean' ? { scanComplete } : {}),
    ...(details['workspaceBound'] === true ? { workspaceBound: true } : {}),
    ...(details['workspaceUnbound'] === true ? { workspaceUnbound: true } : {}),
  };
}
