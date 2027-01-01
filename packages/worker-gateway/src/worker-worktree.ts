/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { newRequestId } from './crypto-utils.js';
import { GatewayError, isGatewayError } from './errors.js';
import {
  clampWorkerErrorStatus,
  isValidWorkerSuccessStatus,
} from './http-utils.js';
import type { JavaWorkspaceRegistrationClient } from './java-workspace-client.js';
import { hasControlChars, isValidCanonicalHostPath } from './path-mapping.js';
import type { RelayCoordinator } from './relay-coordinator.js';
import type { GatewayStore } from './store.js';
import type {
  PersonalWorkspaceRecord,
  WorkerNodeRecord,
  WorkspaceIsolationClass,
} from './types.js';

const WORKTREE_CAPABILITY = 'workspace/worktree/1';
const MIN_WORKTREE_TIMEOUT_MS = 45_000;
const MAX_BRANCH_LIST = 256;
const MAX_BLOCKERS = 32;
const MAX_SUGGESTED_PARENTS = 64;
const SAFE_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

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
  readonly canRemove: boolean;
  readonly forceOverridable: boolean;
  readonly blockers: readonly WorktreeBlockerInfo[];
  readonly dirtyCount: number;
  readonly untrackedCount: number;
  readonly unpushedCount: number;
  readonly alreadyRemoved?: boolean;
}

export interface WorktreeRemoveResult {
  readonly ok: true;
  readonly worktreeRemoved: true;
  readonly branchDeleted: boolean;
  readonly alreadyRemoved?: boolean;
  readonly branchDeleteReason?: string;
}

export type WorkspaceWorktreeResult =
  | WorktreeInspectResult
  | WorktreeCreateResult
  | WorktreePreflightRemoveResult
  | WorktreeRemoveResult;

export interface WorkspaceWorktreeContext {
  readonly store: GatewayStore;
  readonly relay: RelayCoordinator;
  readonly javaClient?: JavaWorkspaceRegistrationClient;
  readonly controlTimeoutMs: number;
  readonly inFlightRemovals: Set<string>;
  readonly requireOwnedWorkspace: (
    tenantId: string,
    actorId: string,
    workspaceId: string,
  ) => PersonalWorkspaceRecord;
  readonly requireOnlineNode: (
    tenantId: string,
    actorId: string,
    nodeId: string,
  ) => WorkerNodeRecord;
  readonly registerWorkspace: (params: {
    tenantId: string;
    actorId: string;
    nodeId: string;
    path: string;
    displayName?: string;
    isolationClass?: WorkspaceIsolationClass;
    idempotencyKey?: string;
    sourceWorkspaceId?: string;
  }) => Promise<PersonalWorkspaceRecord>;
}

type ParsedWorktreeInput =
  | { readonly operation: 'inspect' }
  | {
      readonly operation: 'create';
      readonly branchName: string;
      readonly baseRef?: string;
      readonly existingBranch?: boolean;
      readonly displayName?: string;
      readonly isolationClass?: WorkspaceIsolationClass;
      readonly parentPath?: string;
      readonly idempotencyKey?: string;
    }
  | { readonly operation: 'preflightRemove' }
  | {
      readonly operation: 'remove';
      readonly force: boolean;
      readonly deleteBranch: boolean;
      readonly forceDeleteBranch: boolean;
    };

const CREATE_KEYS = new Set([
  'operation',
  'branchName',
  'baseRef',
  'existingBranch',
  'displayName',
  'isolationClass',
  'parentPath',
  'idempotencyKey',
]);

const REMOVE_KEYS = new Set([
  'operation',
  'force',
  'deleteBranch',
  'forceDeleteBranch',
]);

function invalidOp(message = 'Invalid worktree operation.'): never {
  throw new GatewayError(400, 'invalid_operation', message);
}

function invalidResponse(message: string): never {
  throw new GatewayError(502, 'personal_worker_invalid_response', message);
}

function parseOptionalBoundedString(
  raw: unknown,
  maxLength: number,
  forbidLeadingDash = false,
): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (
    typeof raw !== 'string' ||
    raw.trim().length === 0 ||
    raw.length > maxLength ||
    hasControlChars(raw) ||
    (forbidLeadingDash && raw.startsWith('-'))
  ) {
    invalidOp('Invalid worktree parameter value.');
  }
  return raw;
}

function parseWorktreeInput(
  body: Record<string, unknown>,
): ParsedWorktreeInput {
  const operation = body['operation'];
  const keys = Object.keys(body);
  if (operation === 'inspect' || operation === 'preflightRemove') {
    if (keys.length !== 1) {
      invalidOp();
    }
    return { operation };
  }
  if (operation === 'create') {
    if (keys.some((k) => !CREATE_KEYS.has(k))) {
      invalidOp();
    }
    const branchName = parseOptionalBoundedString(
      body['branchName'],
      256,
      true,
    );
    if (!branchName) {
      invalidOp('branchName is required for worktree creation.');
    }
    const baseRef = parseOptionalBoundedString(body['baseRef'], 256, true);
    if (
      body['existingBranch'] !== undefined &&
      typeof body['existingBranch'] !== 'boolean'
    ) {
      invalidOp('existingBranch must be a boolean.');
    }
    const displayName = parseOptionalBoundedString(body['displayName'], 128);
    let isolationClass: WorkspaceIsolationClass | undefined;
    if (body['isolationClass'] !== undefined) {
      if (
        body['isolationClass'] !== 'session' &&
        body['isolationClass'] !== 'workspace'
      ) {
        invalidOp('isolationClass must be "session" or "workspace".');
      }
      isolationClass = body['isolationClass'];
    }
    const parentPath = parseOptionalBoundedString(body['parentPath'], 1024);
    const idempotencyKey = parseOptionalBoundedString(
      body['idempotencyKey'],
      128,
    );
    return {
      operation: 'create',
      branchName,
      baseRef,
      existingBranch: body['existingBranch'] as boolean | undefined,
      displayName: displayName?.trim(),
      isolationClass,
      parentPath,
      idempotencyKey,
    };
  }
  if (operation === 'remove') {
    if (keys.some((k) => !REMOVE_KEYS.has(k))) {
      invalidOp();
    }
    for (const key of ['force', 'deleteBranch', 'forceDeleteBranch'] as const) {
      if (body[key] !== undefined && typeof body[key] !== 'boolean') {
        invalidOp(`${key} must be a boolean.`);
      }
    }
    return {
      operation: 'remove',
      force: body['force'] === true,
      deleteBranch: body['deleteBranch'] === true,
      forceDeleteBranch: body['forceDeleteBranch'] === true,
    };
  }
  invalidOp();
}

function parseJsonObjectLenient(
  raw: string | undefined,
): Record<string, unknown> {
  if (!raw || raw.trim().length === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed JSON on error responses.
  }
  return {};
}

function parseStrictJsonObject(
  raw: string | undefined,
): Record<string, unknown> {
  if (!raw || raw.trim().length === 0) {
    invalidResponse('Personal worker returned an empty worktree payload.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    invalidResponse('Personal worker returned invalid worktree JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    invalidResponse('Personal worker returned a non-object worktree payload.');
  }
  return parsed as Record<string, unknown>;
}

function parseStrictBlockers(raw: unknown): WorktreeBlockerInfo[] {
  if (!Array.isArray(raw) || raw.length > MAX_BLOCKERS) {
    invalidResponse('Invalid worktree preflight blockers.');
  }
  const out: WorktreeBlockerInfo[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      invalidResponse('Invalid worktree preflight blocker entry.');
    }
    const obj = item as Record<string, unknown>;
    const code = obj['code'];
    const overridable = obj['overridable'];
    const message = obj['message'];
    if (
      typeof code !== 'string' ||
      !SAFE_CODE_PATTERN.test(code) ||
      typeof overridable !== 'boolean' ||
      typeof message !== 'string' ||
      message.length === 0 ||
      message.length > 512 ||
      hasControlChars(message)
    ) {
      invalidResponse('Invalid worktree preflight blocker entry.');
    }
    out.push({ code, overridable, message });
  }
  return out;
}

function parseSafeStringList(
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

function parseNonNegInt(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    invalidResponse('Personal worker returned an invalid numeric count.');
  }
  return raw;
}

function extractSafeErrorBlockers(raw: unknown): WorktreeBlockerInfo[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: WorktreeBlockerInfo[] = [];
  for (const item of raw) {
    if (out.length >= MAX_BLOCKERS) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const code = obj['code'];
    const overridable = obj['overridable'];
    const message = obj['message'];
    if (
      typeof code === 'string' &&
      SAFE_CODE_PATTERN.test(code) &&
      typeof overridable === 'boolean' &&
      typeof message === 'string' &&
      message.length > 0 &&
      message.length <= 512 &&
      !hasControlChars(message)
    ) {
      out.push({ code, overridable, message });
    }
  }
  return out;
}

function extractWorkerErrorDetails(
  body: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const details: Record<string, unknown> = {};
  const blockers = extractSafeErrorBlockers(body['blockers']);
  if (blockers.length > 0) {
    details['blockers'] = blockers;
  }
  const suggestedParents = parseSafeStringList(
    body['suggestedParents'],
    MAX_SUGGESTED_PARENTS,
    1024,
  );
  if (Array.isArray(body['suggestedParents'])) {
    details['suggestedParents'] = suggestedParents;
  }
  if (
    typeof body['parentDir'] === 'string' &&
    body['parentDir'].length > 0 &&
    body['parentDir'].length <= 1024 &&
    !hasControlChars(body['parentDir'])
  ) {
    details['parentDir'] = body['parentDir'];
  }
  if (
    typeof body['hint'] === 'string' &&
    body['hint'].length > 0 &&
    body['hint'].length <= 1200 &&
    !hasControlChars(body['hint'])
  ) {
    details['hint'] = body['hint'];
  }
  for (const key of [
    'dirtyCount',
    'untrackedCount',
    'unpushedCount',
  ] as const) {
    const val = body[key];
    if (typeof val === 'number' && Number.isSafeInteger(val) && val >= 0) {
      details[key] = val;
    }
  }
  return Object.keys(details).length > 0 ? details : undefined;
}

function requireWorktreeCapableWorkspace(
  ctx: WorkspaceWorktreeContext,
  tenantId: string,
  actorId: string,
  workspaceId: string,
): { ws: PersonalWorkspaceRecord; node: WorkerNodeRecord } {
  const ws = ctx.requireOwnedWorkspace(tenantId, actorId, workspaceId);
  const node = ctx.requireOnlineNode(tenantId, actorId, ws.nodeId);
  if (!node.capabilities.includes(WORKTREE_CAPABILITY) || !ws.markerId) {
    throw new GatewayError(
      501,
      'worktree_unsupported',
      'Personal worker does not support worktree operations.',
    );
  }
  return { ws, node };
}

function assertBindingUnchanged(
  ctx: WorkspaceWorktreeContext,
  tenantId: string,
  actorId: string,
  original: PersonalWorkspaceRecord,
  originalNode: WorkerNodeRecord,
): PersonalWorkspaceRecord {
  const current = ctx.requireOwnedWorkspace(
    tenantId,
    actorId,
    original.workspaceId,
  );
  const active = ctx.requireOnlineNode(tenantId, actorId, current.nodeId);
  if (
    !active.capabilities.includes(WORKTREE_CAPABILITY) ||
    active.tokenGeneration !== originalNode.tokenGeneration ||
    current.nodeId !== original.nodeId ||
    current.canonicalRoot !== original.canonicalRoot ||
    current.markerId !== original.markerId ||
    current.registrationRevision !== original.registrationRevision
  ) {
    throw new GatewayError(
      409,
      'workspace_changed',
      'Workspace binding changed during worktree operation.',
    );
  }
  return current;
}

async function relayWorktree(
  ctx: WorkspaceWorktreeContext,
  tenantId: string,
  nodeId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const reply = await ctx.relay.send(tenantId, nodeId, {
    kind: 'WORKSPACE_WORKTREE',
    method: 'POST',
    path: '/workspace-worktree',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    timeoutMs: Math.max(ctx.controlTimeoutMs, MIN_WORKTREE_TIMEOUT_MS),
  });
  if (!isValidWorkerSuccessStatus(reply.status)) {
    const parsed = parseJsonObjectLenient(reply.body);
    const bodyCode =
      typeof parsed['code'] === 'string' &&
      SAFE_CODE_PATTERN.test(parsed['code'])
        ? parsed['code']
        : undefined;
    const replyCode =
      typeof reply.errorCode === 'string' &&
      SAFE_CODE_PATTERN.test(reply.errorCode)
        ? reply.errorCode
        : undefined;
    const code = bodyCode ?? replyCode ?? 'worktree_operation_failed';
    const message =
      typeof parsed['error'] === 'string' &&
      parsed['error'].length > 0 &&
      parsed['error'].length <= 512 &&
      !hasControlChars(parsed['error'])
        ? parsed['error']
        : 'Personal worker worktree operation failed.';
    throw new GatewayError(
      clampWorkerErrorStatus(reply.status, 502),
      code,
      message,
      extractWorkerErrorDetails(parsed),
    );
  }
  return parseStrictJsonObject(reply.body);
}

function parseInspectResult(
  body: Record<string, unknown>,
): WorktreeInspectResult {
  const isGitRepo = body['isGitRepo'];
  const isLinkedWorktree = body['isLinkedWorktree'];
  const canCreate = body['canCreate'];
  const mainRepoRoot = body['mainRepoRoot'];
  const currentBranch = body['currentBranch'];
  const defaultTargetParent = body['defaultTargetParent'];
  if (
    typeof isGitRepo !== 'boolean' ||
    typeof isLinkedWorktree !== 'boolean' ||
    typeof canCreate !== 'boolean'
  ) {
    invalidResponse('Invalid worktree inspect flags.');
  }
  if (
    mainRepoRoot !== null &&
    (typeof mainRepoRoot !== 'string' ||
      !isValidCanonicalHostPath(mainRepoRoot))
  ) {
    invalidResponse('Invalid worktree mainRepoRoot.');
  }
  if (
    currentBranch !== null &&
    (typeof currentBranch !== 'string' ||
      currentBranch.length === 0 ||
      currentBranch.length > 256 ||
      hasControlChars(currentBranch))
  ) {
    invalidResponse('Invalid worktree currentBranch.');
  }
  if (
    defaultTargetParent !== null &&
    (typeof defaultTargetParent !== 'string' ||
      !isValidCanonicalHostPath(defaultTargetParent))
  ) {
    invalidResponse('Invalid worktree defaultTargetParent.');
  }
  const createBlocker =
    typeof body['createBlocker'] === 'string' &&
    SAFE_CODE_PATTERN.test(body['createBlocker'])
      ? body['createBlocker']
      : undefined;
  const parentDir =
    typeof body['parentDir'] === 'string' &&
    body['parentDir'].length > 0 &&
    body['parentDir'].length <= 1024 &&
    !hasControlChars(body['parentDir'])
      ? body['parentDir']
      : undefined;
  const hint =
    typeof body['hint'] === 'string' &&
    body['hint'].length > 0 &&
    body['hint'].length <= 1200 &&
    !hasControlChars(body['hint'])
      ? body['hint']
      : undefined;
  return {
    isGitRepo,
    isLinkedWorktree,
    mainRepoRoot,
    currentBranch,
    branches: parseSafeStringList(body['branches'], MAX_BRANCH_LIST, 256),
    defaultTargetParent,
    canCreate,
    ...(createBlocker ? { createBlocker } : {}),
    ...(parentDir ? { parentDir } : {}),
    ...(hint ? { hint } : {}),
    suggestedParents: parseSafeStringList(
      body['suggestedParents'],
      MAX_SUGGESTED_PARENTS,
      1024,
    ),
  };
}

function parsePreflightResult(
  body: Record<string, unknown>,
): WorktreePreflightRemoveResult {
  const isLinkedWorktree = body['isLinkedWorktree'];
  const canonicalRoot = body['canonicalRoot'];
  const branch = body['branch'];
  const canRemove = body['canRemove'];
  const forceOverridable = body['forceOverridable'];
  if (
    typeof isLinkedWorktree !== 'boolean' ||
    typeof canonicalRoot !== 'string' ||
    !isValidCanonicalHostPath(canonicalRoot) ||
    typeof canRemove !== 'boolean' ||
    typeof forceOverridable !== 'boolean'
  ) {
    invalidResponse('Invalid worktree preflight response.');
  }
  if (
    branch !== null &&
    (typeof branch !== 'string' ||
      branch.length === 0 ||
      branch.length > 256 ||
      hasControlChars(branch))
  ) {
    invalidResponse('Invalid worktree preflight branch.');
  }
  const blockers = parseStrictBlockers(body['blockers']);
  return {
    isLinkedWorktree,
    canonicalRoot,
    branch,
    canRemove,
    forceOverridable,
    blockers,
    dirtyCount: parseNonNegInt(body['dirtyCount']),
    untrackedCount: parseNonNegInt(body['untrackedCount']),
    unpushedCount: parseNonNegInt(body['unpushedCount']),
    ...(body['alreadyRemoved'] === true ? { alreadyRemoved: true } : {}),
  };
}

async function runCompensatingCleanup(
  ctx: WorkspaceWorktreeContext,
  tenantId: string,
  nodeId: string,
  params: {
    canonicalPath: string;
    markerId: string;
    deleteBranch: boolean;
    mainRepoRoot: string;
  },
): Promise<{ status: 'cleaned' | 'failed'; errorCode?: string }> {
  try {
    const reply = await ctx.relay.send(tenantId, nodeId, {
      kind: 'WORKSPACE_WORKTREE',
      method: 'POST',
      path: '/workspace-worktree',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operation: 'remove',
        path: params.canonicalPath,
        markerId: params.markerId,
        force: true,
        deleteBranch: params.deleteBranch,
        forceDeleteBranch: params.deleteBranch,
        sourceMainRepoRoot: params.mainRepoRoot,
      }),
      timeoutMs: Math.max(ctx.controlTimeoutMs, MIN_WORKTREE_TIMEOUT_MS),
    });
    if (isValidWorkerSuccessStatus(reply.status)) {
      return { status: 'cleaned' };
    }
    return {
      status: 'failed',
      errorCode: reply.errorCode ?? 'compensation_remove_failed',
    };
  } catch (error) {
    return {
      status: 'failed',
      errorCode: isGatewayError(error)
        ? error.code
        : 'compensation_remove_failed',
    };
  }
}

export async function executeWorkspaceWorktree(
  ctx: WorkspaceWorktreeContext,
  tenantId: string,
  actorId: string,
  workspaceId: string,
  rawBody: Record<string, unknown>,
  expectedRevision: string | null,
): Promise<WorkspaceWorktreeResult> {
  const input = parseWorktreeInput(rawBody);

  if (input.operation === 'inspect') {
    const { ws, node } = requireWorktreeCapableWorkspace(
      ctx,
      tenantId,
      actorId,
      workspaceId,
    );
    const body = await relayWorktree(ctx, tenantId, node.nodeId, {
      operation: 'inspect',
      path: ws.canonicalRoot,
      markerId: ws.markerId,
    });
    assertBindingUnchanged(ctx, tenantId, actorId, ws, node);
    return parseInspectResult(body);
  }

  if (input.operation === 'create') {
    const { ws, node } = requireWorktreeCapableWorkspace(
      ctx,
      tenantId,
      actorId,
      workspaceId,
    );
    const body = await relayWorktree(ctx, tenantId, node.nodeId, {
      operation: 'create',
      path: ws.canonicalRoot,
      markerId: ws.markerId,
      branchName: input.branchName,
      ...(input.baseRef ? { baseRef: input.baseRef } : {}),
      ...(input.existingBranch ? { existingBranch: true } : {}),
      ...(input.parentPath ? { parentPath: input.parentPath } : {}),
    });

    const canonicalPath = body['canonicalPath'];
    const markerId = body['markerId'];
    const branch = body['branch'];
    const baseCommit = body['baseCommit'];
    const mainRepoRoot = body['mainRepoRoot'];
    if (
      typeof canonicalPath !== 'string' ||
      !isValidCanonicalHostPath(canonicalPath) ||
      typeof markerId !== 'string' ||
      markerId.length === 0 ||
      markerId.length > 128 ||
      typeof branch !== 'string' ||
      branch.length === 0 ||
      branch.length > 256 ||
      hasControlChars(branch) ||
      typeof baseCommit !== 'string' ||
      !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(baseCommit) ||
      typeof mainRepoRoot !== 'string' ||
      !isValidCanonicalHostPath(mainRepoRoot)
    ) {
      invalidResponse('Personal worker returned invalid worktree create data.');
    }

    // Refuse before registration or compensating cleanup if the returned path
    // aliases the source workspace or any already-bound workspace on this node.
    if (
      canonicalPath === ws.canonicalRoot ||
      ctx.store.findWorkspaceByCanonicalRoot(
        tenantId,
        actorId,
        ws.nodeId,
        canonicalPath,
      ) !== null
    ) {
      invalidResponse(
        'Personal worker returned an already-registered path as a new worktree.',
      );
    }

    try {
      assertBindingUnchanged(ctx, tenantId, actorId, ws, node);
      const workspace = await ctx.registerWorkspace({
        tenantId,
        actorId,
        nodeId: ws.nodeId,
        path: canonicalPath,
        displayName: input.displayName || `${ws.displayName} (${branch})`,
        isolationClass: input.isolationClass ?? 'session',
        idempotencyKey: input.idempotencyKey,
        sourceWorkspaceId: ws.workspaceId,
      });
      if (workspace.workspaceId === ws.workspaceId) {
        invalidResponse(
          'Worktree registration did not allocate a new workspace.',
        );
      }
      return {
        workspace,
        branch,
        baseCommit,
        sourceWorkspaceId: ws.workspaceId,
      };
    } catch (error) {
      const comp = await runCompensatingCleanup(ctx, tenantId, node.nodeId, {
        canonicalPath,
        markerId,
        deleteBranch: input.existingBranch !== true,
        mainRepoRoot,
      });
      if (isGatewayError(error)) {
        throw new GatewayError(error.status, error.code, error.message, {
          ...(error.details ?? {}),
          compensation: comp.status,
          ...(comp.errorCode ? { compensationErrorCode: comp.errorCode } : {}),
        });
      }
      throw new GatewayError(
        502,
        'worktree_registration_failed',
        'Failed to register newly created worktree workspace.',
        {
          compensation: comp.status,
          ...(comp.errorCode ? { compensationErrorCode: comp.errorCode } : {}),
        },
      );
    }
  }

  if (input.operation === 'preflightRemove') {
    const { ws, node } = requireWorktreeCapableWorkspace(
      ctx,
      tenantId,
      actorId,
      workspaceId,
    );
    if (ctx.store.hasRunningLeaseForWorkspace(tenantId, ws.workspaceId)) {
      return {
        isLinkedWorktree: Boolean(ws.sourceWorkspaceId),
        canonicalRoot: ws.canonicalRoot,
        branch: null,
        canRemove: false,
        forceOverridable: false,
        blockers: [
          {
            code: 'worktree_active_lease',
            overridable: false,
            message:
              'Workspace currently has an active runtime lease and cannot be removed.',
          },
        ],
        dirtyCount: 0,
        untrackedCount: 0,
        unpushedCount: 0,
      };
    }
    const body = await relayWorktree(ctx, tenantId, node.nodeId, {
      operation: 'preflightRemove',
      path: ws.canonicalRoot,
      markerId: ws.markerId,
    });
    assertBindingUnchanged(ctx, tenantId, actorId, ws, node);
    return parsePreflightResult(body);
  }

  // Four-step fenced removal.
  const lockKey = `${tenantId}\0${workspaceId}`;
  if (ctx.inFlightRemovals.has(lockKey)) {
    throw new GatewayError(
      409,
      'worktree_operation_in_progress',
      'A worktree removal is already in progress for this workspace.',
    );
  }
  ctx.inFlightRemovals.add(lockKey);
  try {
    const { ws, node } = requireWorktreeCapableWorkspace(
      ctx,
      tenantId,
      actorId,
      workspaceId,
    );
    if (
      expectedRevision !== null &&
      expectedRevision !== String(ws.registrationRevision)
    ) {
      throw new GatewayError(
        409,
        'workspace_changed',
        'Workspace registration revision has changed.',
      );
    }

    // Step 1: Verify no running lease + run read-only Worker preflight.
    if (ctx.store.hasRunningLeaseForWorkspace(tenantId, ws.workspaceId)) {
      throw new GatewayError(
        409,
        'worktree_active_lease',
        'Workspace currently has an active runtime lease and cannot be removed.',
      );
    }
    const preflightBody = await relayWorktree(ctx, tenantId, node.nodeId, {
      operation: 'preflightRemove',
      path: ws.canonicalRoot,
      markerId: ws.markerId,
    });
    const preflight = parsePreflightResult(preflightBody);
    assertBindingUnchanged(ctx, tenantId, actorId, ws, node);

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
      throw new GatewayError(409, blocker.code, blocker.message, {
        blockers: preflight.blockers,
        dirtyCount: preflight.dirtyCount,
        untrackedCount: preflight.untrackedCount,
        unpushedCount: preflight.unpushedCount,
      });
    }
    if (
      (!preflight.canRemove || preflight.blockers.length > 0) &&
      !input.force
    ) {
      const first = preflight.blockers[0] ?? {
        code: 'worktree_remove_blocked',
        overridable: true,
        message: 'Worktree removal requires explicit force confirmation.',
      };
      throw new GatewayError(409, first.code, first.message, {
        blockers: preflight.blockers,
        dirtyCount: preflight.dirtyCount,
        untrackedCount: preflight.untrackedCount,
        unpushedCount: preflight.unpushedCount,
      });
    }

    // Step 2: Atomic Java fence (checks active sessions, bindings, tools, schedules).
    if (ctx.javaClient?.manageExternalWorkspace) {
      await ctx.javaClient.manageExternalWorkspace({
        tenantId,
        workspaceId: ws.workspaceId,
        ownerActorId: actorId,
        operation: 'remove',
        requestId: newRequestId(),
      });
    }

    // Step 3: Re-verify lease & binding, then physically remove worktree on Worker.
    if (ctx.store.hasRunningLeaseForWorkspace(tenantId, ws.workspaceId)) {
      throw new GatewayError(
        409,
        'worktree_active_lease',
        'Workspace acquired an active runtime lease before removal.',
      );
    }
    assertBindingUnchanged(ctx, tenantId, actorId, ws, node);

    const sourceWs = ws.sourceWorkspaceId
      ? ctx.store.findWorkspaceById(tenantId, ws.sourceWorkspaceId)
      : null;
    const sourceMainRepoRoot =
      sourceWs && sourceWs.nodeId === ws.nodeId
        ? sourceWs.canonicalRoot
        : undefined;

    const removeBody = await relayWorktree(ctx, tenantId, node.nodeId, {
      operation: 'remove',
      path: ws.canonicalRoot,
      markerId: ws.markerId,
      force: input.force,
      deleteBranch: input.deleteBranch,
      forceDeleteBranch: input.forceDeleteBranch,
      ...(sourceMainRepoRoot ? { sourceMainRepoRoot } : {}),
    });
    if (
      removeBody['ok'] !== true ||
      removeBody['worktreeRemoved'] !== true ||
      typeof removeBody['branchDeleted'] !== 'boolean'
    ) {
      invalidResponse('Personal worker returned invalid worktree remove data.');
    }

    // Step 4: Only delete Gateway workspace record after Worker confirms removal.
    ctx.store.runInTransaction(() => {
      const current = ctx.store.findWorkspaceById(tenantId, ws.workspaceId);
      if (
        current &&
        current.actorId === ws.actorId &&
        current.registrationRevision === ws.registrationRevision &&
        current.canonicalRoot === ws.canonicalRoot &&
        current.markerId === ws.markerId
      ) {
        ctx.store.removeWorkspace(current);
      }
    });

    const branchDeleteReason =
      typeof removeBody['branchDeleteReason'] === 'string' &&
      SAFE_CODE_PATTERN.test(removeBody['branchDeleteReason'])
        ? removeBody['branchDeleteReason']
        : undefined;

    return {
      ok: true,
      worktreeRemoved: true,
      branchDeleted: removeBody['branchDeleted'],
      ...(removeBody['alreadyRemoved'] === true
        ? { alreadyRemoved: true }
        : {}),
      ...(branchDeleteReason ? { branchDeleteReason } : {}),
    };
  } finally {
    ctx.inFlightRemovals.delete(lockKey);
  }
}
