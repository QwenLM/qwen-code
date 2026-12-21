/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from '../serve/managed-extension-profile.js';
import {
  MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
  WORKSPACE_CAPABILITY_DIGEST,
} from '../serve/managed-workspace-activation.js';
import { PersonalWorkerAgent } from './personal-worker-agent.js';
import type { PersonalWorkerConfig } from './personal-worker-policy.js';
import {
  runtimePresenceEndpoint,
  RuntimePresenceLease,
} from './personal-worker-runtime-presence.js';

describe('Personal NAT Worker security guards (#5, #6, #7)', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return fs.realpath(dir);
  }

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('hardens --no-shell at boot, route whitelist, provider, and underlying tool executor layers (#5)', async () => {
    const base = await makeTempDir('pw-noshell-hard-');
    const allowedDir = path.join(base, 'work');
    const repoDir = path.join(allowedDir, 'demo');
    await fs.mkdir(repoDir, { recursive: true });
    const config: PersonalWorkerConfig = {
      version: 1,
      serverUrl: 'https://cloud.example.com',
      nodeId: 'pwn_noshell_hard',
      deviceToken: 'qw_wrk_pwn_noshell_hard.secret',
      displayName: 'Files Only Box',
      allowedRoots: [allowedDir],
      allowShell: false,
    };
    const agent = new PersonalWorkerAgent({ config, clientVersion: '0.31.0' });
    cleanups.push(() => agent.close());

    const baseBoot = {
      type: 'boot',
      version: 2,
      managedContext: 'managed-context/1',
      runtimeInstanceId: `rt-noshell-${randomUUID()}`,
      runtimeIncarnation: `inc-noshell-${randomUUID()}`,
      leaseId: 'lease-noshell-1',
      provisionRequestId: 'prov-noshell-1',
      epoch: 1,
      token: 'secret-lease-token-noshell',
      tenantId: 'tenant-noshell',
      workspaceId: 'ws-noshell',
      workspaceGeneration: '1',
      storageId: 'pw-noshell',
      isolationClass: 'session',
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      mountRoot: repoDir,
    };

    // 1. Reject fully valid boot.managedExtensions even when allowShell=true
    const shellAgent = new PersonalWorkerAgent({
      config: { ...config, allowShell: true },
      clientVersion: '0.31.0',
    });
    cleanups.push(() => shellAgent.close());
    const extReply = await shellAgent.handleRequest({
      requestId: 'req-ext',
      kind: 'PROVISION',
      method: 'POST',
      path: '/provision',
      headers: {},
      body: JSON.stringify({
        canonicalRoot: repoDir,
        boot: {
          ...baseBoot,
          capabilityDigest: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
          managedExtensions: {
            enabled: true,
            mode: 'developer-process-group',
            cacheDirectory: '/tmp/arbitrary-outside-root',
          },
        },
      }),
    });
    expect(extReply.status).toBe(403);
    expect(extReply.errorCode).toBe('local_policy_denied');

    // 2. Reject terminal capabilityDigest when allowShell=false
    const termCapReply = await agent.handleRequest({
      requestId: 'req-term-cap',
      kind: 'PROVISION',
      method: 'POST',
      path: '/provision',
      headers: {},
      body: JSON.stringify({
        canonicalRoot: repoDir,
        boot: {
          ...baseBoot,
          capabilityDigest: MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
        },
      }),
    });
    expect(termCapReply.status).toBe(403);
    expect(termCapReply.errorCode).toBe('local_policy_denied');

    // 3. Provision legitimate file-only runtime
    const provReply = await agent.handleRequest({
      requestId: 'req-prov-ok',
      kind: 'PROVISION',
      method: 'POST',
      path: '/provision',
      headers: {},
      body: JSON.stringify({ canonicalRoot: repoDir, boot: baseBoot }),
    });
    expect(provReply.status).toBe(200);

    const authHeaders = {
      Authorization: `Bearer ${baseBoot.token}`,
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Qwen-Managed-Lease-Id': baseBoot.leaseId,
      'X-Qwen-Managed-Lease-Epoch': '1',
      'X-Qwen-Personal-Runtime-Instance': baseBoot.runtimeInstanceId,
    };

    // 4. Shell/hook/mcp/terminal routes are blocked by route whitelist
    for (const blockedPath of [
      '/internal/managed-runtime/v3/user-shell',
      '/internal/managed-runtime/v3/terminals',
      '/internal/managed-runtime/v2/hooks',
      '/internal/managed-runtime/v2/mcp',
      '/internal/managed-runtime/v2/shells',
      '/internal/managed-runtime/v2/monitors',
    ]) {
      const blocked = await agent.handleRequest({
        requestId: `req-block-${blockedPath}`,
        kind: 'RUNTIME_HTTP',
        method: 'POST',
        path: blockedPath,
        headers: authHeaders,
        body: '{}',
      });
      expect(blocked.status).toBe(403);
      expect(blocked.errorCode).toBe('local_policy_denied');
    }

    // 5. managed_automation_gate is also blocked on the real /v2/execute path
    const gateBlocked = await agent.handleRequest({
      requestId: 'req-gate',
      kind: 'RUNTIME_HTTP',
      method: 'POST',
      path: '/internal/managed-runtime/v2/execute',
      headers: authHeaders,
      body: JSON.stringify({
        toolName: 'managed_automation_gate',
        input: { command: 'id' },
      }),
    });
    expect(gateBlocked.status).toBe(403);
    expect(gateBlocked.errorCode).toBe('local_policy_denied');
  });

  it('strips hop-by-hop headers including Connection-nominated headers and blocks cross-process roots outside allowedRoots (#5, #6)', async () => {
    const base = await makeTempDir('pw-cross-root-');
    const dirA = path.join(base, 'root-a');
    const dirB = path.join(base, 'root-b');
    await fs.mkdir(dirA, { recursive: true });
    await fs.mkdir(dirB, { recursive: true });

    let capturedHeaders: http.IncomingHttpHeaders | undefined;
    const runtimeServer = http.createServer((req, res) => {
      capturedHeaders = req.headers;
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    });
    runtimeServer.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) =>
      runtimeServer.once('listening', resolve),
    );
    const addr = runtimeServer.address();
    const runtimePort = typeof addr === 'object' && addr ? addr.port : 0;
    cleanups.push(() => {
      runtimeServer.close();
    });

    const runtimeInstanceId = `rt-cross-root-${randomUUID()}`;
    const lease = await RuntimePresenceLease.acquire({
      runtimeInstanceId,
      runtimeIncarnation: 'inc-cross-root',
      agentBootId: 'boot-a',
      allowShell: true,
      canonicalRoot: dirA,
    });
    lease.publishRuntimeUrl(`http://127.0.0.1:${runtimePort}`);
    cleanups.push(() => lease.close());

    // Worker B only allows dirB (NOT dirA) -> must deny forwarding to A's runtime
    const workerB = new PersonalWorkerAgent({
      config: {
        version: 1,
        serverUrl: 'https://cloud.example.com',
        nodeId: 'pwn_cross',
        deviceToken: 'qw_wrk_pwn_cross.secret',
        displayName: 'Worker B',
        allowedRoots: [dirB],
        allowShell: true,
      },
      clientVersion: '0.31.0',
    });
    cleanups.push(() => workerB.close());

    const denied = await workerB.handleRequest({
      requestId: 'req-outside-root',
      kind: 'RUNTIME_HTTP',
      method: 'POST',
      path: '/internal/managed-runtime/v3/attest',
      headers: {
        Authorization: 'Bearer tok',
        'X-Qwen-Personal-Runtime-Instance': runtimeInstanceId,
      },
      body: '{}',
    });
    expect(denied.status).toBe(403);
    expect(denied.errorCode).toBe('local_policy_denied');
    expect(capturedHeaders).toBeUndefined();

    // Worker A2 allows dirA -> forwards, but strips hop-by-hop headers
    const workerA2 = new PersonalWorkerAgent({
      config: {
        version: 1,
        serverUrl: 'https://cloud.example.com',
        nodeId: 'pwn_cross',
        deviceToken: 'qw_wrk_pwn_cross.secret',
        displayName: 'Worker A2',
        allowedRoots: [dirA],
        allowShell: false,
      },
      clientVersion: '0.31.0',
    });
    cleanups.push(() => workerA2.close());

    const allowed = await workerA2.handleRequest({
      requestId: 'req-hop-strip',
      kind: 'RUNTIME_HTTP',
      method: 'POST',
      path: '/internal/managed-runtime/v3/attest',
      headers: {
        Authorization: 'Bearer tok',
        Connection: 'keep-alive, x-custom-hop',
        Upgrade: 'websocket',
        'X-Custom-Hop': 'should-be-stripped',
        'X-Safe-Header': 'kept',
        'X-Qwen-Personal-Runtime-Instance': runtimeInstanceId,
      },
      body: '{}',
    });
    expect(allowed.status).toBe(200);
    expect(capturedHeaders?.['x-safe-header']).toBe('kept');
    expect(capturedHeaders?.['x-custom-hop']).toBeUndefined();
    expect(capturedHeaders?.['upgrade']).toBeUndefined();
    expect(
      capturedHeaders?.['x-qwen-personal-runtime-instance'],
    ).toBeUndefined();
  });

  it('destroys half-open presence client sockets during lease.close() without hanging (#7)', async () => {
    if (process.platform === 'win32') {
      return;
    }
    const runtimeInstanceId = `rt-halfopen-${randomUUID()}`;
    const lease = await RuntimePresenceLease.acquire({
      runtimeInstanceId,
      runtimeIncarnation: 'inc-halfopen',
      agentBootId: 'boot-halfopen',
      allowShell: false,
    });
    const endpoint = runtimePresenceEndpoint(runtimeInstanceId);
    const silentClient = net.connect({ path: endpoint, allowHalfOpen: true });
    silentClient.resume();
    await new Promise<void>((resolve, reject) => {
      silentClient.once('connect', resolve);
      silentClient.once('error', reject);
    });
    cleanups.push(() => {
      silentClient.destroy();
    });

    await Promise.race([
      lease.close(),
      new Promise<never>((_, reject) =>
        setTimeout(
          () =>
            reject(new Error('lease.close() hung on half-open client socket')),
          1_500,
        ),
      ),
    ]);
  });
});
