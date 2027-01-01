/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { isLoopbackAddress, isLoopbackBind } from './loopback-binds.js';
import { signedManagedHeaders } from './managed-local-signed-headers.js';
import {
  findRemoveBlockingError,
  parseManagedWorktreePayload,
  projectSafeWorktreeError,
  projectWorktreeInspectResult,
  projectWorktreePreflightResult,
  projectWorktreeRemoveResult,
  validateWorktreeCreateEnvelope,
} from './managed-local-worker-worktree.js';

const base = '/v1/personal-workers';
const runnerPath = /^\/nodes\/[\w-]{1,128}\/runner$/;
const workspaceAction =
  /^\/workspaces\/(pw_[a-f0-9]{16})\/(git|manage|worktree)$/;
const responseLimit = 1024 * 1024;
const diffLimit = 512 * 1024;

function workspacePayload(route: string, input?: Record<string, unknown>) {
  if (route === 'worktree') {
    return parseManagedWorktreePayload(input);
  }
  const operation = input?.['operation'];
  if (route === 'git') {
    return operation === 'status' || operation === 'diff'
      ? { operation }
      : null;
  }
  if (operation === 'remove') return { operation };
  const name = input?.['displayName'];
  if (
    operation !== 'rename' ||
    typeof name !== 'string' ||
    !name.trim() ||
    name.trim().length > 128 ||
    /\p{Cc}/u.test(name)
  )
    return null;
  return { operation, displayName: name.trim() };
}

function workspaceResult(result: Record<string, unknown>, operation: string) {
  if (operation === 'remove' || operation === 'rename') {
    if (result['ok'] !== true) throw new Error('Invalid management result');
    return { ok: true };
  }
  const { branch, changed, diff, isWorktree } = result;
  if (
    (branch !== null &&
      (typeof branch !== 'string' ||
        !branch ||
        branch.length > 1024 ||
        /\p{Cc}/u.test(branch))) ||
    typeof changed !== 'number' ||
    !Number.isSafeInteger(changed) ||
    changed < 0 ||
    (operation === 'status' &&
      isWorktree !== undefined &&
      typeof isWorktree !== 'boolean') ||
    (operation === 'diff' &&
      (typeof diff !== 'string' || Buffer.byteLength(diff) > diffLimit))
  )
    throw new Error('Invalid Git result');
  return operation === 'diff'
    ? { branch, changed, diff }
    : {
        branch,
        changed,
        ...(typeof isWorktree === 'boolean' ? { isWorktree } : {}),
      };
}

export function isLoopbackWorkerGatewayHost(hostname: string): boolean {
  return isLoopbackBind(hostname);
}

export function isManagedLocalWorkerManagementUrl(publicUrl: string): boolean {
  if (!URL.canParse(publicUrl)) return false;
  const gateway = new URL(publicUrl);
  return (
    !gateway.username &&
    !gateway.password &&
    !gateway.search &&
    !gateway.hash &&
    gateway.pathname === '/' &&
    (gateway.protocol === 'https:' ||
      (gateway.protocol === 'http:' &&
        isLoopbackWorkerGatewayHost(gateway.hostname)))
  );
}

interface WorkerJavaOptions {
  url: string;
  internalUrl: string;
  signingKey: string;
  operatorToken: string;
}

interface WorkerWorkspace {
  tenantId?: string;
  actorId?: string;
  workspaceId: string;
  nodeId: string;
  canonicalRoot: string;
  virtualMountRoot: string;
  aliasPath: string;
  providerId: string;
  physicalKey: string;
  registrationRevision: number;
  storageRef?: string;
  displayName: string;
  isolationClass: 'session' | 'workspace';
  foregroundShellSupported?: boolean;
  markerId?: string | null;
  sourceWorkspaceId?: string;
  createdAt?: number;
  updatedAt?: number;
}

function validateLoopbackJavaUrl(value: string, label: string): string {
  if (!URL.canParse(value)) throw new Error(label);
  const url = new URL(value);
  if (
    url.protocol !== 'http:' ||
    !isLoopbackAddress(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  ) {
    throw new Error(label);
  }
  return url.origin;
}

export async function isSameWorkspacePath(
  requested: string,
  canonical: string,
): Promise<boolean> {
  const trim = (value: string) =>
    value.length > 1 ? value.replace(/[\\/]+$/, '') : value;
  if (trim(requested) === trim(canonical)) return true;
  const resolved = await realpath(requested).catch(() => undefined);
  if (resolved) {
    const caseInsensitive =
      process.platform === 'win32' || process.platform === 'darwin';
    const normalize = (value: string) => {
      const trimmed = trim(value);
      return caseInsensitive ? trimmed.toLowerCase() : trimmed;
    };
    return normalize(resolved) === normalize(canonical);
  }
  const windowsPath =
    /^[a-z]:[\\/]/i.test(requested) || /^[a-z]:[\\/]/i.test(canonical);
  if (windowsPath) {
    return (
      path.win32.normalize(trim(requested)).toLowerCase() ===
      path.win32.normalize(trim(canonical)).toLowerCase()
    );
  }
  return path.posix.normalize(trim(requested)) === trim(canonical);
}

function parseWorkerWorkspace(
  value: unknown,
  tenantId: string,
  actorId: string,
): WorkerWorkspace {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid workspace response');
  }
  const record = value as Record<string, unknown>;
  const text = (key: string, max = 1024, pattern?: RegExp): string => {
    const item = record[key];
    if (
      typeof item !== 'string' ||
      !item ||
      item.length > max ||
      pattern?.test(item) === false
    ) {
      throw new Error('Invalid workspace response');
    }
    return item;
  };
  const workspaceId = text('workspaceId', 128);
  const nodeId = text('nodeId', 128, /^[A-Za-z0-9._:-]+$/);
  const physicalKey = text('physicalKey', 128, /^[A-Za-z0-9._-]+$/);
  const virtualMountRoot = text('virtualMountRoot', 2048);
  const aliasPath = text('aliasPath', 2048);
  const canonicalRoot = text('canonicalRoot', 4096);
  const registrationRevision = record['registrationRevision'];
  const isolationClass = record['isolationClass'];
  const derivedPhysicalKey = `pwk_${createHash('sha256')
    .update(
      `personal-worker-storage/1\0${tenantId}\0${actorId}\0${nodeId}\0${canonicalRoot}`,
    )
    .digest('hex')
    .slice(0, 48)}`;
  if (
    typeof registrationRevision !== 'number' ||
    !Number.isSafeInteger(registrationRevision) ||
    registrationRevision < 1
  ) {
    throw new Error('Invalid workspace revision');
  }
  const derivedWorkspaceId = `pw_${createHash('sha256')
    .update(
      registrationRevision === 1
        ? `personal-worker-workspace/1\0${physicalKey}`
        : `personal-worker-workspace/2\0${physicalKey}\0${registrationRevision}`,
    )
    .digest('hex')
    .slice(0, 16)}`;
  if (
    !/^pw_[a-f0-9]{16}$/.test(workspaceId) ||
    workspaceId !== derivedWorkspaceId ||
    physicalKey !== derivedPhysicalKey ||
    virtualMountRoot !== `/personal/${workspaceId}` ||
    aliasPath !== virtualMountRoot ||
    !/^(?:\/|[A-Za-z]:[\\/])/.test(canonicalRoot) ||
    canonicalRoot.includes('\0') ||
    (isolationClass !== 'session' && isolationClass !== 'workspace')
  ) {
    throw new Error('Invalid workspace response');
  }
  const result: WorkerWorkspace = {
    workspaceId,
    nodeId,
    canonicalRoot,
    virtualMountRoot,
    aliasPath,
    providerId: text('providerId', 128, /^[A-Za-z0-9._-]+$/),
    physicalKey,
    registrationRevision,
    displayName: text('displayName', 512),
    isolationClass,
  };
  const supported = record['foregroundShellSupported'];
  if (supported !== undefined) {
    if (typeof supported !== 'boolean')
      throw new Error('Invalid workspace response');
    result.foregroundShellSupported = supported;
  }
  for (const key of ['tenantId', 'actorId'] as const) {
    if (record[key] !== undefined) {
      if (record[key] !== (key === 'tenantId' ? tenantId : actorId)) {
        throw new Error('Invalid workspace response');
      }
      result[key] = record[key];
    }
  }
  for (const key of ['storageRef', 'markerId'] as const) {
    const item = record[key];
    if (item === null && key === 'markerId') {
      result.markerId = null;
    } else if (typeof item === 'string' && item.length <= 512) {
      result[key] = item;
    } else if (item !== undefined) {
      throw new Error('Invalid workspace response');
    }
  }
  const sourceWorkspaceId = record['sourceWorkspaceId'];
  if (sourceWorkspaceId !== undefined && sourceWorkspaceId !== null) {
    if (
      typeof sourceWorkspaceId !== 'string' ||
      !/^pw_[a-f0-9]{16}$/.test(sourceWorkspaceId)
    ) {
      throw new Error('Invalid workspace response');
    }
    result.sourceWorkspaceId = sourceWorkspaceId;
  }
  for (const key of ['createdAt', 'updatedAt'] as const) {
    const item = record[key];
    if (typeof item === 'number' && Number.isFinite(item)) {
      result[key] = item;
    } else if (item !== undefined) {
      throw new Error('Invalid workspace response');
    }
  }
  return result;
}

async function readBoundJson(
  response: Response,
  limit = responseLimit,
): Promise<unknown> {
  if (!response.body) throw new Error('Missing response');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new Error('Oversized response');
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function gatewayErrorCode(
  response: Response,
  managementToken?: string,
): Promise<string> {
  const safeCode = (candidate: unknown): string | null =>
    typeof candidate === 'string' &&
    /^[a-z][a-z0-9_]{0,63}$/.test(candidate) &&
    candidate !== managementToken
      ? candidate
      : null;
  try {
    const body = await readBoundJson(response, 64 * 1024);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('Invalid error');
    }
    const error = (body as Record<string, unknown>)['error'];
    const code =
      safeCode(error) ??
      (error && typeof error === 'object' && !Array.isArray(error)
        ? safeCode((error as Record<string, unknown>)['code'])
        : null);
    if (code) return code;
  } catch {
    // Hide malformed or non-JSON upstream errors.
  }
  return 'worker_gateway_request_failed';
}

async function readJavaWorkspaces(
  java: WorkerJavaOptions,
  tenantId: string,
  actorId: string,
  payload:
    | { workspaceId: string; includeRemoved?: boolean }
    | { limit: number; cursor?: string },
  signal: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  const lookup = 'workspaceId' in payload;
  const path = `/api/agent/web-shell/v1/workspaces/${lookup ? 'get' : 'query'}`;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const response = await fetch(`${java.url}${path}`, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: {
      ...signedManagedHeaders({
        method: 'POST',
        path,
        body,
        signingKey: java.signingKey,
        tenantId,
        actorId,
      }),
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body,
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (lookup && response.status === 404) return undefined;
    throw new Error('Java workspace lookup failed');
  }
  const result = await readBoundJson(response);
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('Invalid Java workspace response');
  }
  return result as Record<string, unknown>;
}

async function javaWorkspaceState(
  java: WorkerJavaOptions,
  workspaceId: string,
  tenantId: string,
  actorId: string,
): Promise<'absent' | 'removed' | 'visible'> {
  const result = await readJavaWorkspaces(
    java,
    tenantId,
    actorId,
    { workspaceId, includeRemoved: true },
    AbortSignal.timeout(15_000),
  );
  if (!result) return 'absent';
  if (result['workspaceId'] !== workspaceId) {
    throw new Error('Invalid Java workspace response');
  }
  return result['state'] === 'removed' ? 'removed' : 'visible';
}

function hasWorkspaceId(value: unknown): value is { workspaceId: string } {
  return (
    !!value &&
    typeof value === 'object' &&
    'workspaceId' in value &&
    typeof value.workspaceId === 'string' &&
    value.workspaceId.length > 0
  );
}

async function listBoundWorkspaces(
  java: WorkerJavaOptions,
  tenantId: string,
  actorId: string,
  records: unknown,
  signal: AbortSignal,
) {
  if (!Array.isArray(records)) throw new Error('Invalid workspace list');
  const workspaces = (records as unknown[]).filter(hasWorkspaceId);
  // A Gateway record can outlive a failed Java registration. Refresh is read-only.
  const missing = new Set(workspaces.map((workspace) => workspace.workspaceId));
  let cursor: string | undefined;
  while (missing.size) {
    const page = await readJavaWorkspaces(
      java,
      tenantId,
      actorId,
      { limit: 100, cursor },
      signal,
    );
    if (
      !page ||
      !Array.isArray(page['data']) ||
      typeof page['hasMore'] !== 'boolean'
    ) {
      throw new Error('Invalid Java workspace list');
    }
    for (const item of page['data'] as unknown[]) {
      if (!hasWorkspaceId(item)) {
        throw new Error('Invalid Java workspace summary');
      }
      if (!('state' in item) || item.state !== 'removed') {
        missing.delete(item.workspaceId);
      }
    }
    if (!page['hasMore']) break;
    const next = page['nextCursor'];
    if (typeof next !== 'string' || !next || next === cursor) {
      throw new Error('Invalid Java workspace cursor');
    }
    cursor = next;
  }
  return workspaces.filter((workspace) => !missing.has(workspace.workspaceId));
}

async function javaOperatorPost(
  java: WorkerJavaOptions,
  tenantId: string,
  path: string,
  payload: Record<string, unknown>,
  signal = AbortSignal.timeout(15_000),
): Promise<{ status: number; code?: string }> {
  const body = JSON.stringify(payload);
  const response = await fetch(`${java.internalUrl}${path}`, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: {
      Authorization: `Bearer ${java.operatorToken}`,
      'X-Qwen-Tenant-Id': tenantId,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body,
  });
  if (response.status === 409) {
    return { status: 409, code: await gatewayErrorCode(response) };
  }
  await response.body?.cancel();
  return { status: response.status };
}

class WorkspaceConflictError extends Error {}

async function confirmJavaWorkspace(
  java: WorkerJavaOptions,
  workspace: WorkerWorkspace,
  tenantId: string,
  actorId: string,
): Promise<'visible' | 'removed'> {
  const state = await javaWorkspaceState(
    java,
    workspace.workspaceId,
    tenantId,
    actorId,
  );
  if (state !== 'absent') return state;
  const bindingHash = createHash('sha256')
    .update(`${tenantId}\0${workspace.physicalKey}\0${workspace.workspaceId}`)
    .digest('hex')
    .slice(0, 32);
  const register = (idempotencyKey: string) =>
    javaOperatorPost(
      java,
      tenantId,
      '/internal/managed-workspaces/v1/storage:register-external',
      {
        identity: {
          providerId: workspace.providerId,
          physicalKey: workspace.physicalKey,
          registrationRevision: workspace.registrationRevision,
        },
        alias: {
          tenantWorkspaceId: workspace.workspaceId,
          aliasPath: workspace.virtualMountRoot,
          mountRoot: workspace.virtualMountRoot,
          isolationClass: workspace.isolationClass,
          privateOwnerActorId: actorId,
          ownerSelfRecovery: true,
        },
        idempotencyKey,
        requestId: randomUUID(),
      },
    );
  let storage = await register(`pw-storage-${bindingHash}`);
  // Older Serve versions registered rebinds under a different receipt key.
  if (workspace.registrationRevision > 1 && storage.code === 'alias_conflict') {
    storage = await register(`pw-reg-${workspace.workspaceId}:storage`);
  }
  if (storage.status === 409) throw new WorkspaceConflictError();
  if (storage.status !== 200) {
    throw new Error('Java workspace registration failed');
  }
  const { status: materialized } = await javaOperatorPost(
    java,
    tenantId,
    '/internal/managed-workspaces/v1/workspace:materialize-external',
    {
      registeredAliasId: workspace.workspaceId,
      displayName: workspace.displayName,
      ownerActorId: actorId,
      idempotencyKey: `pw-workspace-${bindingHash}`,
      requestId: randomUUID(),
    },
  );
  if (materialized !== 200 && materialized !== 409) {
    throw new Error('Java workspace materialization failed');
  }
  if (
    (await javaWorkspaceState(
      java,
      workspace.workspaceId,
      tenantId,
      actorId,
    )) !== 'visible'
  ) {
    throw new Error('Java workspace was not confirmed');
  }
  return 'visible';
}

async function gatewayJson(
  response: Response,
  path: string,
  token?: string,
): Promise<Record<string, unknown>> {
  if (!response.body) throw new Error('Missing gateway response');
  // Allow for JSON escaping of each diff byte plus the status fields.
  const limit = path.endsWith('/git') ? 6 * diffLimit + 8192 : responseLimit;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new Error('Oversized gateway response');
    }
    chunks.push(value);
  }
  const result: unknown = JSON.parse(
    Buffer.concat(chunks).toString('utf8'),
    (key, value: unknown) => {
      if (
        token &&
        (key.includes(token) ||
          (typeof value === 'string' && value.includes(token)))
      ) {
        throw new Error('Unsafe gateway response');
      }
      if (
        /(?:token|deviceCode|secret|authorization|cookie)$/i.test(key) &&
        !(key === 'enrollmentToken' && path === '/enrollment-tokens')
      ) {
        return undefined;
      }
      return value;
    },
  );
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('Invalid gateway response');
  }
  if (runnerPath.test(path)) {
    const { enabled } = result as Record<string, unknown>;
    if (typeof enabled !== 'boolean')
      throw new Error('Invalid runner response');
    return { enabled };
  }
  if (path === '/enrollment-tokens') {
    const { pairingId, displayName, enrollmentToken, expiresAt } =
      result as Record<string, unknown>;
    if (
      typeof pairingId !== 'string' ||
      typeof displayName !== 'string' ||
      typeof enrollmentToken !== 'string' ||
      !/^qw_enr_[\w-]+$/.test(enrollmentToken) ||
      typeof expiresAt !== 'number'
    ) {
      throw new Error('Invalid enrollment response');
    }
    return { pairingId, displayName, enrollmentToken, expiresAt };
  }
  return result as Record<string, unknown>;
}

export function mountManagedLocalWorkerManagement(
  app: express.Application,
  options: {
    publicUrl: string;
    managementToken?: string;
    tenantId: string;
    actorId: string;
    authorized: (req: express.Request) => boolean;
    capabilitySyncSignal?: AbortSignal;
    java: WorkerJavaOptions;
  },
) {
  const { publicUrl, managementToken, tenantId, actorId, authorized } = options;
  if (!isManagedLocalWorkerManagementUrl(publicUrl)) {
    throw new Error('Invalid worker gateway origin');
  }
  const gateway = new URL(publicUrl);
  const java = {
    ...options.java,
    url: validateLoopbackJavaUrl(
      options.java.url,
      'Invalid worker gateway Java URL',
    ),
    internalUrl: validateLoopbackJavaUrl(
      options.java.internalUrl,
      'Invalid worker gateway Java URL',
    ),
  };

  const gatewayHeaders = {
    'X-Qwen-Tenant-Id': tenantId,
    'X-Qwen-Actor-Id': actorId,
    ...(managementToken ? { 'X-Qwen-Management-Token': managementToken } : {}),
  };

  // Standalone gateways without a Java client return the current capability
  // on bind and list. Only Serve has the loopback operator credential.
  const managing = new Set<string>();
  const synced = new Map<string, boolean>();
  let writes = Promise.resolve();
  function syncCapability(workspace: WorkerWorkspace, signal?: AbortSignal) {
    const { providerId, workspaceId, foregroundShellSupported } = workspace;
    if (foregroundShellSupported === undefined) return;
    const update = writes.then(async () => {
      synced.delete(workspaceId);
      const { status } = await javaOperatorPost(
        java,
        tenantId,
        '/internal/managed-workspaces/v1/storage:update-capabilities',
        {
          providerId,
          tenantWorkspaceId: workspaceId,
          foregroundShellSupported,
          requestId: randomUUID(),
        },
        signal,
      );
      if (status !== 200) throw new Error('Java capability update failed');
      synced.set(workspaceId, foregroundShellSupported);
    });
    writes = update.catch(() => {});
    return update;
  }

  const shutdown = options.capabilitySyncSignal;
  if (shutdown && !shutdown.aborted) {
    const refresh = async () => {
      const signal = AbortSignal.any([shutdown, AbortSignal.timeout(15_000)]);
      const before = writes;
      const response = await fetch(`${gateway.origin}${base}/workspaces`, {
        method: 'GET',
        redirect: 'error',
        headers: gatewayHeaders,
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        return;
      }
      const result = await gatewayJson(
        response,
        '/workspaces',
        managementToken,
      );
      if (!Array.isArray(result['workspaces'])) return;
      const snapshot = (result['workspaces'] as unknown[]).map((item) =>
        parseWorkerWorkspace(item, tenantId, actorId),
      );
      const changed = snapshot.filter(
        (ws) =>
          ws.foregroundShellSupported !== undefined &&
          synced.get(ws.workspaceId) !== ws.foregroundShellSupported,
      );
      const visible = await listBoundWorkspaces(
        java,
        tenantId,
        actorId,
        changed,
        signal,
      );
      // A bind that completed during discovery has a fresher snapshot.
      if (signal.aborted || before !== writes) return;
      // Prune cache entries for workspaces no longer in the snapshot so the map
      // does not grow across bind/unbind churn over the daemon's lifetime.
      const snapshotIds = new Set(snapshot.map((ws) => ws.workspaceId));
      for (const id of synced.keys()) {
        if (!snapshotIds.has(id)) synced.delete(id);
      }
      for (const workspace of visible) {
        void syncCapability(workspace as WorkerWorkspace, signal);
      }
      await writes;
    };
    let timer: NodeJS.Timeout;
    const poll = () => {
      void refresh()
        .catch(() => {})
        .finally(() => {
          if (!shutdown.aborted) timer = setTimeout(poll, 10_000).unref();
        });
    };
    shutdown.addEventListener('abort', () => clearTimeout(timer), {
      once: true,
    });
    poll();
  }

  const parse = express.json({ limit: '64kb', inflate: false });
  app.use(
    base,
    (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      const peer = req.socket.remoteAddress?.replace(/^::ffff:/, '') ?? '';
      if (!isLoopbackAddress(peer) || !isLoopbackBind(req.hostname)) {
        res.sendStatus(404);
        return;
      }
      if (!authorized(req)) {
        res.sendStatus(403);
        return;
      }
      const node = /^\/nodes\/[\w-]+$/.test(req.path);
      const pairingNode = /^\/pairings\/[\w-]{1,128}\/node$/.test(req.path);
      if (
        (req.method === 'GET' &&
          (req.path === '/nodes' ||
            node ||
            pairingNode ||
            req.path === '/workspaces')) ||
        (req.method === 'DELETE' && node)
      ) {
        next();
        return;
      }
      const runner = req.method === 'POST' && runnerPath.test(req.path);
      const action = req.method === 'POST' && workspaceAction.exec(req.path);
      let required: string[] = [];
      let optional: string[] = [];
      if (req.method === 'PATCH' && node) {
        required = ['displayName'];
      } else if (req.method === 'POST' && req.path === '/enrollment-tokens') {
        optional = ['displayName'];
      } else if (
        req.method === 'POST' &&
        req.path === '/device-codes/approve'
      ) {
        required = ['userCode'];
        optional = ['displayName'];
      } else if (req.method === 'POST' && req.path === '/device-codes/deny') {
        required = ['userCode'];
      } else if (
        req.method === 'POST' &&
        (req.path === '/probe-directory' || req.path === '/list-directory')
      ) {
        required = ['nodeId', 'path'];
      } else if (req.method === 'POST' && req.path === '/workspaces') {
        required = ['nodeId', 'path'];
        optional = ['displayName', 'isolationClass', 'idempotencyKey'];
      } else if (!runner && !action) {
        res.sendStatus(404);
        return;
      }
      parse(req, res, (error?: { status?: number }) => {
        if (error) {
          res.sendStatus(error.status ?? 400);
          return;
        }
        const input = req.body as Record<string, unknown> | undefined;
        if (action) {
          const payload = workspacePayload(action[2]!, input);
          if (!payload) {
            res.sendStatus(400);
            return;
          }
          res.locals['workerInput'] = payload;
          res.locals['workerBody'] = JSON.stringify(payload);
          next();
          return;
        }
        if (runner) {
          const enabled = input?.['enabled'];
          const revision = input?.['revision'];
          if (
            typeof enabled !== 'boolean' ||
            (enabled && (typeof revision !== 'string' || !revision))
          ) {
            res.sendStatus(400);
            return;
          }
          res.locals['workerBody'] = JSON.stringify(
            enabled ? { enabled, revision } : { enabled },
          );
          next();
          return;
        }
        if (
          !input ||
          Array.isArray(input) ||
          required.some((key) => typeof input[key] !== 'string') ||
          optional.some((key) => key in input && typeof input[key] !== 'string')
        ) {
          res.sendStatus(400);
          return;
        }
        res.locals['workerInput'] = input;
        res.locals['workerBody'] = JSON.stringify(input, [
          ...required,
          ...optional,
        ]);
        next();
      });
    },
    async (req, res) => {
      const body = res.locals['workerBody'] as string | undefined;
      const query =
        req.path === '/nodes' && req.query['includeRevoked'] === 'true'
          ? '?includeRevoked=true'
          : '';
      const signal = AbortSignal.timeout(30_000);
      const action = workspaceAction.exec(req.path);
      const isWorktree = action?.[2] === 'worktree';
      const payload = res.locals['workerInput'] as
        | { operation: string; force?: boolean }
        | undefined;
      const mutation =
        action?.[2] === 'manage' ||
        (isWorktree && payload?.operation === 'remove')
          ? action?.[1]
          : undefined;
      if (mutation) {
        if (managing.has(mutation)) {
          res.sendStatus(409);
          return;
        }
        managing.add(mutation);
      }
      try {
        const headers: Record<string, string> = { ...gatewayHeaders };
        if (body) headers['Content-Type'] = 'application/json';
        if (action && payload) {
          if (!managementToken?.trim()) {
            res.sendStatus(403);
            return;
          }
          const workspaceId = action[1]!;
          const detail = `/workspaces/${workspaceId}`;
          const owned = await fetch(`${gateway.origin}${base}${detail}`, {
            method: 'GET',
            redirect: 'error',
            headers: gatewayHeaders,
            signal,
          });
          if (!owned.ok) {
            await owned.body?.cancel();
            if (owned.status === 404 && payload.operation === 'remove') {
              try {
                const state = await javaWorkspaceState(
                  java,
                  workspaceId,
                  tenantId,
                  actorId,
                );
                if (state === 'removed') {
                  res.json(
                    isWorktree
                      ? {
                          ok: true,
                          worktreeRemoved: true,
                          branchDeleted: false,
                          alreadyRemoved: true,
                        }
                      : { ok: true },
                  );
                  return;
                }
              } catch {
                // Fall through to the original 404 on lookup errors.
              }
            }
            res.sendStatus(
              owned.status === 404 || owned.status === 403 ? 404 : 502,
            );
            return;
          }
          const binding = parseWorkerWorkspace(
            await gatewayJson(owned, detail, managementToken),
            tenantId,
            actorId,
          );
          if (binding.workspaceId !== workspaceId)
            throw new Error('Wrong workspace');
          if (owned.headers.get('X-Qwen-Workspace-Management') !== '1') {
            res.sendStatus(501);
            return;
          }
          const allowRemoved =
            payload.operation === 'remove' ||
            (isWorktree && payload.operation === 'preflightRemove');
          const summary = await readJavaWorkspaces(
            java,
            tenantId,
            actorId,
            allowRemoved
              ? { workspaceId, includeRemoved: true }
              : { workspaceId },
            signal,
          );
          if (
            summary?.['workspaceId'] !== workspaceId ||
            (summary['state'] !== 'active' &&
              !(allowRemoved && summary['state'] === 'removed'))
          ) {
            res.sendStatus(404);
            return;
          }
          if (isWorktree) {
            const sendWorktreeError = async (resp: Response) => {
              const failStatus = resp.status >= 400 ? resp.status : 502;
              const raw = await readBoundJson(resp, 64 * 1024).catch(
                () => undefined,
              );
              res.status(failStatus).json({
                error: projectSafeWorktreeError(raw, managementToken),
              });
            };
            const forwardWorktree = (
              wtBody: string,
              extraHeaders?: Record<string, string>,
            ) =>
              fetch(`${gateway.origin}${base}${req.path}`, {
                method: 'POST',
                redirect: 'error',
                signal: AbortSignal.timeout(60_000),
                headers: {
                  ...gatewayHeaders,
                  'Content-Type': 'application/json',
                  ...(extraHeaders ?? {}),
                },
                body: wtBody,
              });
            if (payload.operation === 'remove') {
              // Step 1: Read-only preflight before touching Java or disk.
              const preResp = await forwardWorktree(
                JSON.stringify({ operation: 'preflightRemove' }),
              );
              if (!preResp.ok) {
                await sendWorktreeError(preResp);
                return;
              }
              const preflight = projectWorktreePreflightResult(
                await gatewayJson(preResp, req.path, managementToken),
              );
              const blocked = findRemoveBlockingError(
                preflight,
                payload.force === true,
              );
              if (blocked) {
                res.status(409).json({ error: blocked });
                return;
              }
              // Step 2: Atomic Java fence (active sessions, bindings, tools, schedules).
              const { status } = await javaOperatorPost(
                java,
                tenantId,
                '/internal/managed-workspaces/v1/workspace:manage-external',
                {
                  workspaceId,
                  ownerActorId: actorId,
                  operation: 'remove',
                  requestId: randomUUID(),
                },
                signal,
              );
              if (status === 409) throw new WorkspaceConflictError();
              if (status !== 200) {
                throw new Error('Java workspace management failed');
              }
              // Step 3+4: Gateway runs physical removal on Worker then removes Gateway row.
              const rmResp = await forwardWorktree(body!, {
                'X-Qwen-Workspace-Revision': String(
                  binding.registrationRevision,
                ),
              });
              if (!rmResp.ok) {
                await sendWorktreeError(rmResp);
                return;
              }
              const rmResult = projectWorktreeRemoveResult(
                await gatewayJson(rmResp, req.path, managementToken),
              );
              res.json(rmResult);
              return;
            }
            const wtResp = await forwardWorktree(body!);
            if (!wtResp.ok) {
              await sendWorktreeError(wtResp);
              return;
            }
            const wtJson = await gatewayJson(wtResp, req.path, managementToken);
            if (payload.operation === 'inspect') {
              res.json(projectWorktreeInspectResult(wtJson));
              return;
            }
            if (payload.operation === 'preflightRemove') {
              res.json(projectWorktreePreflightResult(wtJson));
              return;
            }
            const env = validateWorktreeCreateEnvelope(wtJson, workspaceId);
            const createdWs = parseWorkerWorkspace(
              env.rawWorkspace,
              tenantId,
              actorId,
            );
            if (
              createdWs.workspaceId === workspaceId ||
              createdWs.nodeId !== binding.nodeId
            ) {
              throw new Error('Worktree workspace identity mismatch');
            }
            if (
              (await confirmJavaWorkspace(
                java,
                createdWs,
                tenantId,
                actorId,
              )) !== 'visible'
            ) {
              throw new Error('Java worktree workspace was not confirmed');
            }
            await syncCapability(createdWs);
            res.json({
              workspace: createdWs,
              branch: env.branch,
              baseCommit: env.baseCommit,
              sourceWorkspaceId: env.sourceWorkspaceId,
            });
            return;
          }
          if (action[2] === 'manage') {
            const { status } = await javaOperatorPost(
              java,
              tenantId,
              '/internal/managed-workspaces/v1/workspace:manage-external',
              {
                workspaceId,
                ownerActorId: actorId,
                ...payload,
                requestId: randomUUID(),
              },
              signal,
            );
            if (status === 409) throw new WorkspaceConflictError();
            if (status !== 200)
              throw new Error('Java workspace management failed');
            headers['X-Qwen-Workspace-Revision'] = String(
              binding.registrationRevision,
            );
          }
        }
        const forward = (
          attemptSignal: AbortSignal = AbortSignal.timeout(30_000),
        ) =>
          fetch(`${gateway.origin}${base}${req.path}${query}`, {
            method: req.method,
            redirect: 'error',
            signal: attemptSignal,
            headers,
            body,
          });
        // Archiving hides the row. Retry transient failures with the original
        // revision so a new binding cannot be removed by this request.
        let response: Response;
        if (action && payload?.operation === 'remove') {
          const first = await forward().catch(() => undefined);
          if (first && first.status < 500) response = first;
          else {
            await first?.body?.cancel();
            response = await forward();
          }
        } else response = await forward();
        if (!response.ok) {
          const failStatus = response.status >= 400 ? response.status : 502;
          const failCode = await gatewayErrorCode(response, managementToken);
          // A Java-retired leftover row blocks offline re-adds from the UI; clean
          // it via Gateway's local tombstone delete and retry once when cleared.
          if (
            req.method === 'POST' &&
            req.path === '/workspaces' &&
            managementToken?.trim()
          ) {
            let cleaned = false;
            try {
              const input = res.locals['workerInput'] as
                | { nodeId?: unknown; path?: unknown }
                | undefined;
              const listed = await fetch(
                `${gateway.origin}${base}/workspaces`,
                {
                  method: 'GET',
                  redirect: 'error',
                  headers: gatewayHeaders,
                  signal,
                },
              );
              if (listed.ok && input && typeof input.path === 'string') {
                const body = (await gatewayJson(
                  listed,
                  '/workspaces',
                  managementToken,
                )) as { workspaces?: unknown[] };
                for (const item of body.workspaces ?? []) {
                  try {
                    const candidate = parseWorkerWorkspace(
                      item,
                      tenantId,
                      actorId,
                    );
                    if (
                      candidate.nodeId === input.nodeId &&
                      (await isSameWorkspacePath(
                        input.path,
                        candidate.canonicalRoot,
                      )) &&
                      (await javaWorkspaceState(
                        java,
                        candidate.workspaceId,
                        tenantId,
                        actorId,
                      )) === 'removed'
                    ) {
                      const path = `/workspaces/${candidate.workspaceId}/manage`;
                      const retired = await fetch(
                        `${gateway.origin}${base}${path}`,
                        {
                          method: 'POST',
                          redirect: 'error',
                          signal,
                          headers: {
                            ...headers,
                            'X-Qwen-Workspace-Revision': String(
                              candidate.registrationRevision,
                            ),
                          },
                          body: JSON.stringify({ operation: 'remove' }),
                        },
                      );
                      await retired.body?.cancel();
                      if (retired.ok) cleaned = true;
                    }
                  } catch {
                    // Keep original registration failure on cleanup errors.
                  }
                }
              } else {
                await listed.body?.cancel();
              }
            } catch {
              // Keep original registration failure on listing errors.
            }
            if (cleaned) {
              const retry = await forward().catch(() => undefined);
              if (retry?.ok) response = retry;
              else {
                await retry?.body?.cancel();
                res.status(failStatus).json({
                  error: {
                    code: failCode,
                    message: 'Worker Gateway request failed',
                  },
                });
                return;
              }
            } else {
              res.status(failStatus).json({
                error: {
                  code: failCode,
                  message: 'Worker Gateway request failed',
                },
              });
              return;
            }
          } else {
            res.status(failStatus).json({
              error: {
                code: failCode,
                message: 'Worker Gateway request failed',
              },
            });
            return;
          }
        }
        const result = await gatewayJson(response, req.path, managementToken);
        if (req.method === 'GET' && req.path === '/workspaces') {
          const workspaces = await listBoundWorkspaces(
            java,
            tenantId,
            actorId,
            result['workspaces'],
            signal,
          );
          res.json({ workspaces });
          return;
        }
        if (req.method === 'POST' && req.path === '/workspaces') {
          const input = res.locals['workerInput'] as
            | { nodeId?: unknown; path?: unknown }
            | undefined;
          let workspace = parseWorkerWorkspace(result, tenantId, actorId);
          if (
            !input ||
            typeof input.path !== 'string' ||
            workspace.nodeId !== input.nodeId ||
            !(await isSameWorkspacePath(input.path, workspace.canonicalRoot))
          ) {
            throw new Error('Workspace does not match the request');
          }
          // A crash after Java retired the alias can leave the old Gateway row hidden.
          if (
            (await confirmJavaWorkspace(java, workspace, tenantId, actorId)) ===
            'removed'
          ) {
            if (!managementToken?.trim())
              throw new Error('Management unavailable');
            const path = `/workspaces/${workspace.workspaceId}/manage`;
            const retired = await fetch(`${gateway.origin}${base}${path}`, {
              method: 'POST',
              redirect: 'error',
              signal,
              headers: {
                ...headers,
                'X-Qwen-Workspace-Revision': String(
                  workspace.registrationRevision,
                ),
              },
              body: JSON.stringify({ operation: 'remove' }),
            });
            if (!retired.ok) {
              await retired.body?.cancel();
              throw new Error('Workspace removal was not confirmed');
            }
            workspaceResult(
              await gatewayJson(retired, path, managementToken),
              'remove',
            );
            const retry = await forward();
            if (!retry.ok) {
              await retry.body?.cancel();
              throw new Error('Workspace rebind failed');
            }
            const next = parseWorkerWorkspace(
              await gatewayJson(retry, req.path, managementToken),
              tenantId,
              actorId,
            );
            if (
              next.physicalKey !== workspace.physicalKey ||
              next.registrationRevision <= workspace.registrationRevision ||
              (await confirmJavaWorkspace(java, next, tenantId, actorId)) !==
                'visible'
            ) {
              throw new Error('Invalid replacement workspace');
            }
            workspace = next;
          }
          await syncCapability(workspace);
          res.json(workspace);
          return;
        }
        res.json(
          action && payload
            ? workspaceResult(result, payload.operation)
            : result,
        );
      } catch (error) {
        if (error instanceof WorkspaceConflictError) {
          res.status(409).json({
            error: {
              code: 'workspace_conflict',
              message: 'Workspace conflict',
            },
          });
          return;
        }
        const timedOut =
          signal.aborted ||
          (error instanceof Error &&
            (error.name === 'TimeoutError' || error.name === 'AbortError'));
        const code = timedOut
          ? 'worker_gateway_timeout'
          : 'worker_gateway_request_failed';
        res.status(timedOut ? 504 : 502).json({
          error: { code, message: 'Worker Gateway request failed' },
        });
      } finally {
        if (mutation) managing.delete(mutation);
      }
    },
  );
}
