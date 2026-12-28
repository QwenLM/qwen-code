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

const base = '/v1/personal-workers';
const runnerPath = /^\/nodes\/[\w-]{1,128}\/runner$/;
const responseLimit = 1024 * 1024;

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
  const derivedWorkspaceId = `pw_${createHash('sha256')
    .update(`personal-worker-workspace/1\0${physicalKey}`)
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
    (isolationClass !== 'session' && isolationClass !== 'workspace') ||
    typeof registrationRevision !== 'number' ||
    !Number.isSafeInteger(registrationRevision) ||
    registrationRevision < 1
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
  payload: { workspaceId: string } | { limit: number; cursor?: string },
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

async function javaWorkspaceVisible(
  java: WorkerJavaOptions,
  workspaceId: string,
  tenantId: string,
  actorId: string,
): Promise<boolean> {
  const result = await readJavaWorkspaces(
    java,
    tenantId,
    actorId,
    { workspaceId },
    AbortSignal.timeout(15_000),
  );
  if (!result) return false;
  if (result['workspaceId'] !== workspaceId) {
    throw new Error('Invalid Java workspace response');
  }
  return true;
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
      missing.delete(item.workspaceId);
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
): Promise<number> {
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
  await response.body?.cancel();
  return response.status;
}

async function confirmJavaWorkspace(
  java: WorkerJavaOptions,
  workspace: WorkerWorkspace,
  tenantId: string,
  actorId: string,
): Promise<void> {
  if (
    await javaWorkspaceVisible(java, workspace.workspaceId, tenantId, actorId)
  ) {
    return;
  }
  const baseKey = `pw-reg-${workspace.workspaceId}`;
  const storage = await javaOperatorPost(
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
      idempotencyKey: `${baseKey}:storage`,
      requestId: randomUUID(),
    },
  );
  if (storage !== 200 && storage !== 409) {
    throw new Error('Java workspace registration failed');
  }
  const materialized = await javaOperatorPost(
    java,
    tenantId,
    '/internal/managed-workspaces/v1/workspace:materialize-external',
    {
      registeredAliasId: workspace.workspaceId,
      displayName: workspace.displayName,
      ownerActorId: actorId,
      idempotencyKey: `${baseKey}:workspace`,
      requestId: randomUUID(),
    },
  );
  if (materialized !== 200 && materialized !== 409) {
    throw new Error('Java workspace materialization failed');
  }
  if (
    !(await javaWorkspaceVisible(
      java,
      workspace.workspaceId,
      tenantId,
      actorId,
    ))
  ) {
    throw new Error('Java workspace was not confirmed');
  }
}

async function gatewayJson(
  response: Response,
  path: string,
  token?: string,
): Promise<Record<string, unknown>> {
  if (!response.body) throw new Error('Missing gateway response');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > responseLimit) {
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
  const synced = new Map<string, boolean>();
  let writes = Promise.resolve();
  function syncCapability(workspace: WorkerWorkspace, signal?: AbortSignal) {
    const { providerId, workspaceId, foregroundShellSupported } = workspace;
    if (foregroundShellSupported === undefined) return;
    const update = writes.then(async () => {
      synced.delete(workspaceId);
      const status = await javaOperatorPost(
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
      } else if (!runner) {
        res.sendStatus(404);
        return;
      }
      parse(req, res, (error?: { status?: number }) => {
        if (error) {
          res.sendStatus(error.status ?? 400);
          return;
        }
        const input = req.body as Record<string, unknown> | undefined;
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
      try {
        const response = await fetch(
          `${gateway.origin}${base}${req.path}${query}`,
          {
            method: req.method,
            redirect: 'error',
            signal,
            headers: {
              ...gatewayHeaders,
              ...(body ? { 'Content-Type': 'application/json' } : {}),
            },
            body,
          },
        );
        if (!response.ok) {
          const code = await gatewayErrorCode(response, managementToken);
          res.status(response.status >= 400 ? response.status : 502).json({
            error: { code, message: 'Worker Gateway request failed' },
          });
          return;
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
          const workspace = parseWorkerWorkspace(result, tenantId, actorId);
          if (
            !input ||
            typeof input.path !== 'string' ||
            workspace.nodeId !== input.nodeId ||
            !(await isSameWorkspacePath(input.path, workspace.canonicalRoot))
          ) {
            throw new Error('Workspace does not match the request');
          }
          await confirmJavaWorkspace(java, workspace, tenantId, actorId);
          await syncCapability(workspace);
          res.json(workspace);
          return;
        }
        res.json(result);
      } catch {
        const code = signal.aborted
          ? 'worker_gateway_timeout'
          : 'worker_gateway_request_failed';
        res.status(signal.aborted ? 504 : 502).json({
          error: { code, message: 'Worker Gateway request failed' },
        });
      }
    },
  );
}
