/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {
  AcpSessionBridge,
  BridgeSessionExecutionSnapshot,
  BridgeSessionSummary,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { readSessionPrsDetailed } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { readWorktreeSessionStrict } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { atomicWriteJSON } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { normalizeSessionIdForLookup } from '@qwen-code/serve/support/config/session-id.js';
import { getHeadCommit } from './server/git-branch-ops.js';

export const MAX_PERSISTED_SUB_SESSION_RESULTS = 256;
export const MAX_PERSISTED_SUB_SESSION_RESULT_BYTES = 128 * 1024;
export const MAX_STORED_SUB_SESSION_RESULT_CHARS = 8_000;

const MAX_SESSION_SIDECAR_BYTES = 64 * 1024;
const MAX_PR_URL_CHARS = 2_048;
const MAX_BRANCH_CHARS = 255;
const MAX_SHA_CHARS = 64;
const MAX_TARGET_WORKSPACE_CWD_CHARS = 4_096;
const WORKTREE_HEAD_TIMEOUT_MS = 2_000;
const IDENTITY_DIR_NAME = 'sub-session-results';
const SAFE_SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
const SHA_PATTERN = /^[0-9a-fA-F]{7,64}$/;
// eslint-disable-next-line no-control-regex -- rejecting control characters and whitespace
const UNSAFE_TEXT_PATTERN = /[\s\x00-\x1f\x7f]/;

export type SubSessionUnavailableReason =
  | 'unknown'
  | 'ambiguous'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'lost_contact'
  | 'not_recorded'
  | 'evicted'
  | 'store_corrupt'
  | 'store_unreadable';

export interface SubSessionDeliveryPr {
  number: number;
  url: string;
  state?: 'open' | 'merged' | 'closed';
}

export interface SubSessionDeliverySummary {
  resultAvailable: boolean;
  pr?: SubSessionDeliveryPr;
  branch?: string;
  head?: string;
}

export interface TrustedDeliveryMetadata {
  pr?: SubSessionDeliveryPr;
  branch?: string;
  head?: string;
}

export interface SubSessionResultIdentity {
  workspaceId: string;
  parentSessionId: string;
  targetSessionId: string;
  targetWorkspaceCwd: string;
  taskId: string;
  daemonLink?: string;
  targetWorkspaceId?: string;
}

export interface PersistedSubSessionResult {
  version: 1;
  identity: SubSessionResultIdentity;
  status: 'completed' | 'failed' | 'cancelled';
  endTime: number;
  result: string;
  delivery: SubSessionDeliverySummary;
}

export interface PersistedSubSessionResultInput {
  status: 'completed' | 'failed' | 'cancelled';
  endTime: number;
  result: string;
  delivery: SubSessionDeliverySummary;
}

export type ReadSubSessionResult =
  | { status: 'ok'; record: PersistedSubSessionResult }
  | { status: 'missing' }
  | { status: 'invalid' }
  | { status: 'error' };

export interface WriteSubSessionResultOptions {
  maxEntries?: number;
  flush?: boolean;
}

export interface CollectTrustedDeliveryMetadataOptions {
  bridge?: AcpSessionBridge;
  sessionId: string;
  parentSessionId: string;
  workspaceCwd: string;
  runtimeBaseDir?: string;
  linked?: boolean;
  readWorktreeHead?: (worktreePath: string) => Promise<string | undefined>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBoundedNonEmptyString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function isNodeError(error: unknown): error is { code?: string } {
  return typeof error === 'object' && error !== null && 'code' in error;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function canonicalIdentity(identity: SubSessionResultIdentity): string {
  return JSON.stringify([
    identity.workspaceId,
    identity.parentSessionId,
    identity.targetSessionId,
    identity.targetWorkspaceCwd,
    identity.taskId,
    identity.daemonLink ?? null,
    identity.targetWorkspaceId ?? null,
  ]);
}

export function isValidSubSessionResultIdentity(
  value: unknown,
): value is SubSessionResultIdentity {
  if (!isPlainObject(value)) return false;
  if (!isBoundedNonEmptyString(value['workspaceId'], 256)) return false;
  if (!isBoundedNonEmptyString(value['parentSessionId'], 512)) return false;
  if (!isBoundedNonEmptyString(value['targetSessionId'], 512)) return false;
  if (
    !isBoundedNonEmptyString(
      value['targetWorkspaceCwd'],
      MAX_TARGET_WORKSPACE_CWD_CHARS,
    )
  ) {
    return false;
  }
  if (!isBoundedNonEmptyString(value['taskId'], 512)) return false;
  if (
    value['daemonLink'] !== undefined &&
    !isBoundedNonEmptyString(value['daemonLink'], 256)
  ) {
    return false;
  }
  if (
    value['targetWorkspaceId'] !== undefined &&
    !isBoundedNonEmptyString(value['targetWorkspaceId'], 256)
  ) {
    return false;
  }
  return true;
}

function canonicalIdentityObject(
  identity: SubSessionResultIdentity,
): SubSessionResultIdentity {
  return {
    workspaceId: identity.workspaceId,
    parentSessionId: identity.parentSessionId,
    targetSessionId: identity.targetSessionId,
    targetWorkspaceCwd: identity.targetWorkspaceCwd,
    taskId: identity.taskId,
    ...(identity.daemonLink !== undefined
      ? { daemonLink: identity.daemonLink }
      : {}),
    ...(identity.targetWorkspaceId !== undefined
      ? { targetWorkspaceId: identity.targetWorkspaceId }
      : {}),
  };
}

export function subSessionResultPath(
  rootDir: string,
  identity: SubSessionResultIdentity,
): string {
  return path.join(
    rootDir,
    IDENTITY_DIR_NAME,
    sha256Hex(identity.workspaceId),
    `${sha256Hex(canonicalIdentity(identity))}.json`,
  );
}

function parseDeliveryPr(
  value: Record<string, unknown>,
): SubSessionDeliveryPr | undefined {
  const number = value['number'];
  const url = value['url'];
  const state = value['state'];
  if (
    typeof number !== 'number' ||
    !Number.isSafeInteger(number) ||
    number <= 0
  ) {
    return undefined;
  }
  if (
    !isBoundedNonEmptyString(url, MAX_PR_URL_CHARS) ||
    UNSAFE_TEXT_PATTERN.test(url)
  ) {
    return undefined;
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return undefined;
    }
  } catch {
    return undefined;
  }
  if (
    state !== undefined &&
    state !== 'open' &&
    state !== 'merged' &&
    state !== 'closed'
  ) {
    return undefined;
  }
  return {
    number,
    url,
    ...(state !== undefined ? { state } : {}),
  };
}

function sanitizeBranch(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_BRANCH_CHARS ||
    UNSAFE_TEXT_PATTERN.test(value)
  ) {
    return undefined;
  }
  return value;
}

function sanitizeHeadSha(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    value.length > MAX_SHA_CHARS ||
    !SHA_PATTERN.test(value)
  ) {
    return undefined;
  }
  return value;
}

function sanitizeWorktreePath(value: unknown): string | undefined {
  if (
    !isBoundedNonEmptyString(value, MAX_TARGET_WORKSPACE_CWD_CHARS) ||
    UNSAFE_TEXT_PATTERN.test(value) ||
    !path.isAbsolute(value)
  ) {
    return undefined;
  }
  return value;
}

function parseDeliverySummary(
  value: unknown,
): SubSessionDeliverySummary | undefined {
  if (!isPlainObject(value)) return undefined;
  const resultAvailable = value['resultAvailable'];
  if (typeof resultAvailable !== 'boolean') return undefined;
  let pr: SubSessionDeliveryPr | undefined;
  if (value['pr'] !== undefined) {
    if (!isPlainObject(value['pr'])) return undefined;
    pr = parseDeliveryPr(value['pr']);
    if (!pr) return undefined;
  }
  let branch: string | undefined;
  if (value['branch'] !== undefined) {
    branch = sanitizeBranch(value['branch']);
    if (!branch) return undefined;
  }
  let head: string | undefined;
  if (value['head'] !== undefined) {
    head = sanitizeHeadSha(value['head']);
    if (!head) return undefined;
  }
  return {
    resultAvailable,
    ...(pr ? { pr } : {}),
    ...(branch ? { branch } : {}),
    ...(head ? { head } : {}),
  };
}

function parsePersistedRecord(
  value: unknown,
): PersistedSubSessionResult | undefined {
  if (!isPlainObject(value)) return undefined;
  if (value['version'] !== 1) return undefined;
  if (!isValidSubSessionResultIdentity(value['identity'])) return undefined;
  const status = value['status'];
  if (status !== 'completed' && status !== 'failed' && status !== 'cancelled') {
    return undefined;
  }
  const endTime = value['endTime'];
  if (typeof endTime !== 'number' || !Number.isFinite(endTime) || endTime < 0) {
    return undefined;
  }
  const result = value['result'];
  if (
    typeof result !== 'string' ||
    result.length > MAX_STORED_SUB_SESSION_RESULT_CHARS
  ) {
    return undefined;
  }
  const delivery = parseDeliverySummary(value['delivery']);
  if (!delivery) return undefined;
  return {
    version: 1,
    identity: canonicalIdentityObject(value['identity']),
    status,
    endTime,
    result,
    delivery,
  };
}

export interface PruneSubSessionResultDirectoryOptions {
  maxEntries?: number;
  keep?: string;
}

export async function pruneSubSessionResultDirectory(
  dir: string,
  options: PruneSubSessionResultDirectoryOptions = {},
): Promise<void> {
  const maxEntries = options.maxEntries ?? MAX_PERSISTED_SUB_SESSION_RESULTS;
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return;
  }
  const jsonNames = names.filter((name) => name.endsWith('.json'));
  const keep = options.keep;
  const keepPresent = keep !== undefined && jsonNames.includes(keep);
  const total = jsonNames.length;
  let excess = total - maxEntries;
  if (excess <= 0) return;
  const candidates = jsonNames.filter(
    (name) => !(keepPresent && name === keep),
  );
  const stats = await Promise.all(
    candidates.map(async (name) => {
      try {
        const stat = await fs.lstat(path.join(dir, name));
        if (!stat.isFile() || stat.nlink !== 1) return undefined;
        return { name, mtimeMs: stat.mtimeMs };
      } catch {
        return undefined;
      }
    }),
  );
  const ordered = stats
    .filter((entry): entry is { name: string; mtimeMs: number } => !!entry)
    .sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
  for (const entry of ordered) {
    if (excess <= 0) break;
    try {
      await fs.unlink(path.join(dir, entry.name));
      excess -= 1;
    } catch {
      // Best-effort pruning must not undo a completed write.
    }
  }
}

export async function writeSubSessionResult(
  rootDir: string,
  identity: SubSessionResultIdentity,
  input: PersistedSubSessionResultInput,
  options: WriteSubSessionResultOptions = {},
): Promise<void> {
  if (!isValidSubSessionResultIdentity(identity)) {
    throw new Error('Invalid sub-session result identity.');
  }
  if (
    typeof input.result !== 'string' ||
    input.result.length > MAX_STORED_SUB_SESSION_RESULT_CHARS
  ) {
    throw new Error('Sub-session result text exceeds the storage bound.');
  }
  if (
    typeof input.endTime !== 'number' ||
    !Number.isFinite(input.endTime) ||
    input.endTime < 0
  ) {
    throw new Error('Invalid sub-session result end time.');
  }
  if (
    input.status !== 'completed' &&
    input.status !== 'failed' &&
    input.status !== 'cancelled'
  ) {
    throw new Error('Invalid sub-session result status.');
  }
  const delivery = parseDeliverySummary(input.delivery);
  if (!delivery) {
    throw new Error('Invalid sub-session delivery summary.');
  }
  const record: PersistedSubSessionResult = {
    version: 1,
    identity: canonicalIdentityObject(identity),
    status: input.status,
    endTime: input.endTime,
    result: input.result,
    delivery,
  };
  const serialized = JSON.stringify(record, null, 2);
  if (
    Buffer.byteLength(serialized, 'utf8') >
    MAX_PERSISTED_SUB_SESSION_RESULT_BYTES
  ) {
    throw new Error('Persisted sub-session result exceeds the size bound.');
  }
  const filePath = subSessionResultPath(rootDir, identity);
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await atomicWriteJSON(filePath, record, {
    mode: 0o600,
    forceMode: true,
    noFollow: true,
    flush: options.flush ?? true,
  });
  await pruneSubSessionResultDirectory(dir, {
    maxEntries: options.maxEntries ?? MAX_PERSISTED_SUB_SESSION_RESULTS,
    keep: path.basename(filePath),
  }).catch(() => undefined);
}

type BoundedFileRead =
  | { status: 'ok'; text: string }
  | { status: 'missing' }
  | { status: 'invalid' }
  | { status: 'error' };

async function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
): Promise<BoundedFileRead> {
  let before;
  try {
    before = await fs.lstat(filePath, { bigint: true });
  } catch (error) {
    if (
      isNodeError(error) &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    ) {
      return { status: 'missing' };
    }
    return { status: 'error' };
  }
  if (
    before.isSymbolicLink() ||
    !before.isFile() ||
    before.nlink !== 1n ||
    before.size > BigInt(maxBytes)
  ) {
    return { status: 'invalid' };
  }
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
  let handle;
  try {
    handle = await fs.open(filePath, flags);
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') {
      return { status: 'missing' };
    }
    if (isNodeError(error) && error.code === 'ELOOP') {
      return { status: 'invalid' };
    }
    return { status: 'error' };
  }
  try {
    const opened = await handle.stat({ bigint: true });
    if (
      !opened.isFile() ||
      opened.nlink !== 1n ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.size > BigInt(maxBytes)
    ) {
      return { status: 'invalid' };
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const chunk = await handle.read(
        buffer,
        bytesRead,
        buffer.length - bytesRead,
        bytesRead,
      );
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
    if (bytesRead > maxBytes) return { status: 'invalid' };
    const after = await fs.lstat(filePath, { bigint: true });
    if (
      !after.isFile() ||
      after.nlink !== 1n ||
      after.dev !== opened.dev ||
      after.ino !== opened.ino
    ) {
      return { status: 'invalid' };
    }
    return { status: 'ok', text: buffer.toString('utf8', 0, bytesRead) };
  } catch {
    return { status: 'error' };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function readSubSessionResult(
  rootDir: string,
  identity: SubSessionResultIdentity,
): Promise<ReadSubSessionResult> {
  if (!isValidSubSessionResultIdentity(identity)) {
    return { status: 'error' };
  }
  const read = await readBoundedRegularFile(
    subSessionResultPath(rootDir, identity),
    MAX_PERSISTED_SUB_SESSION_RESULT_BYTES,
  );
  if (read.status !== 'ok') return read;
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    return { status: 'invalid' };
  }
  const record = parsePersistedRecord(parsed);
  if (!record) return { status: 'invalid' };
  if (canonicalIdentity(record.identity) !== canonicalIdentity(identity)) {
    return { status: 'invalid' };
  }
  return { status: 'ok', record };
}

interface PickedPrMetadata {
  pr?: SubSessionDeliveryPr;
  headSha?: string;
  headRefName?: string;
}

function pickDeliveryPrFromList(prs: unknown): PickedPrMetadata {
  if (!Array.isArray(prs)) return {};
  for (let index = prs.length - 1; index >= 0; index -= 1) {
    const entry = prs[index];
    if (!isPlainObject(entry)) continue;
    if (entry['source'] === 'review') continue;
    const pr = parseDeliveryPr(entry);
    if (!pr) continue;
    const activity = entry['activity'];
    const headSha = isPlainObject(activity)
      ? sanitizeHeadSha(activity['headSha'])
      : undefined;
    const headRefName = sanitizeBranch(entry['headRefName']);
    return {
      pr,
      ...(headSha ? { headSha } : {}),
      ...(headRefName ? { headRefName } : {}),
    };
  }
  return {};
}

function matchesTargetSummary(
  summary: BridgeSessionSummary,
  sessionId: string,
  workspaceCwd: string,
  normalizedParent: string,
): boolean {
  if (summary.sessionId !== sessionId) return false;
  if (
    typeof summary.workspaceCwd === 'string' &&
    summary.workspaceCwd !== workspaceCwd
  ) {
    return false;
  }
  if (
    typeof summary.parentSessionId === 'string' &&
    normalizeSessionIdForLookup(summary.parentSessionId) !== normalizedParent
  ) {
    return false;
  }
  return true;
}

async function isSafeSidecarFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(filePath);
    return (
      stat.isFile() &&
      stat.nlink === 1 &&
      stat.size > 0 &&
      stat.size <= MAX_SESSION_SIDECAR_BYTES
    );
  } catch {
    return false;
  }
}

async function resolveWorktreeHead(
  worktreePath: string,
): Promise<string | undefined> {
  if (!path.isAbsolute(worktreePath)) return undefined;
  if (!existsSync(path.join(worktreePath, '.git'))) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      getHeadCommit(worktreePath),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), WORKTREE_HEAD_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function collectTrustedDeliveryMetadata(
  options: CollectTrustedDeliveryMetadataOptions,
): Promise<TrustedDeliveryMetadata> {
  if (options.linked) return {};
  const { sessionId, workspaceCwd } = options;
  if (
    !SAFE_SESSION_ID_PATTERN.test(sessionId) ||
    sessionId.includes('..') ||
    !workspaceCwd
  ) {
    return {};
  }
  const normalizedParent = normalizeSessionIdForLookup(options.parentSessionId);
  let summary: BridgeSessionSummary | undefined;
  let snapshot: BridgeSessionExecutionSnapshot | undefined;
  if (options.bridge) {
    let summaryRejected = false;
    try {
      const candidate = options.bridge.getSessionSummary(sessionId);
      if (
        candidate &&
        matchesTargetSummary(
          candidate,
          sessionId,
          workspaceCwd,
          normalizedParent,
        )
      ) {
        summary = candidate;
      } else if (candidate) {
        summaryRejected = true;
      }
    } catch {
      // Session may have been reaped; persisted sidecars remain usable.
    }
    if (!summaryRejected) {
      try {
        const candidate = options.bridge.getSessionExecutionSnapshot(sessionId);
        if (candidate && candidate.workspaceCwd === workspaceCwd) {
          snapshot = candidate;
        }
      } catch {
        // Best-effort metadata.
      }
    }
  }

  let branch: string | undefined;
  let worktreePath: string | undefined;
  let pr: SubSessionDeliveryPr | undefined;
  let prHeadSha: string | undefined;
  let prHeadRefName: string | undefined;

  if (summary) {
    branch =
      sanitizeBranch(summary.worktree?.branch) ??
      sanitizeBranch(summary.branch?.name);
    worktreePath = sanitizeWorktreePath(summary.worktree?.path);
    const picked = pickDeliveryPrFromList(summary.prs);
    pr = picked.pr;
    prHeadSha = picked.headSha;
    prHeadRefName = picked.headRefName;
  }
  if (snapshot?.worktree) {
    branch ??= sanitizeBranch(snapshot.worktree.branch);
    worktreePath ??= sanitizeWorktreePath(snapshot.worktree.path);
  }

  if ((!pr || !branch || !worktreePath) && options.runtimeBaseDir) {
    const chatsDir = path.join(
      new Storage(workspaceCwd, options.runtimeBaseDir).getProjectDir(),
      'chats',
    );
    if (!branch || !worktreePath) {
      const sidecar = await readWorktreeSessionStrict(
        path.join(chatsDir, `${sessionId}.worktree.json`),
      );
      if (
        sidecar.state === 'valid' &&
        (sidecar.session.workspaceCwd === undefined ||
          sidecar.session.workspaceCwd === workspaceCwd)
      ) {
        branch ??= sanitizeBranch(sidecar.session.worktreeBranch);
        worktreePath ??= sanitizeWorktreePath(sidecar.session.worktreePath);
      }
    }
    if (!pr) {
      const prPath = path.join(chatsDir, `${sessionId}.pr.json`);
      if (await isSafeSidecarFile(prPath)) {
        try {
          const sidecar = await readSessionPrsDetailed(prPath);
          if (sidecar.status === 'ok') {
            const picked = pickDeliveryPrFromList(sidecar.prs);
            pr = picked.pr;
            prHeadSha = picked.headSha;
            prHeadRefName = picked.headRefName;
          }
        } catch {
          // Unreadable sidecar is missing metadata, not a failure to deliver.
        }
      }
    }
  }

  branch ??= prHeadRefName;
  let head: string | undefined;
  if (worktreePath) {
    const readHead = options.readWorktreeHead ?? resolveWorktreeHead;
    try {
      head = sanitizeHeadSha(await readHead(worktreePath));
    } catch {
      head = undefined;
    }
  }
  head ??= sanitizeHeadSha(prHeadSha);

  return {
    ...(pr ? { pr } : {}),
    ...(branch ? { branch } : {}),
    ...(head ? { head } : {}),
  };
}
