/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { RemoteShellResultPublisher } from '../serve/remote-shell-result-publication.js';
import { PersonalWorkerAgent } from './personal-worker-agent.js';
import { runPersonalWorkerStreamSession } from './personal-worker-stream.js';
import {
  canonicalizeAllowedRoots,
  evaluateDirectoryAccess,
  loadPersonalWorkerConfig,
  normalizeServerUrl,
  savePersonalWorkerConfig,
  type PersonalWorkerConfig,
} from './personal-worker-policy.js';

const WORKSPACE_CAPABILITY_DIGEST = `sha256:${createHash('sha256')
  .update('qwen-code/managed-workspace-execution/1')
  .digest('hex')}`;

describe('Personal NAT Worker policy and agent', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return fs.realpath(dir);
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('saves config with 0600 permissions and rejects broad roots by default', async () => {
    const root = await makeTempDir('pw-cfg-');
    const configPath = path.join(root, 'nested', 'personal-worker.json');
    const projectDir = path.join(root, 'project-a');
    await fs.mkdir(projectDir);

    const allowedRoots = await canonicalizeAllowedRoots([projectDir]);
    expect(allowedRoots).toEqual([projectDir]);

    await expect(
      canonicalizeAllowedRoots([path.parse(root).root]),
    ).rejects.toThrow(/Refusing to authorize broad root/);
    await expect(canonicalizeAllowedRoots([os.homedir()])).rejects.toThrow(
      /Refusing to authorize broad root/,
    );

    expect(() => normalizeServerUrl('http://agent.example.com')).toThrow(
      /Refusing plaintext http:\/\/ for non-loopback host/,
    );
    expect(normalizeServerUrl('http://127.0.0.1:8080/')).toBe(
      'http://127.0.0.1:8080',
    );
    expect(normalizeServerUrl('http://agent.example.com/', true)).toBe(
      'http://agent.example.com',
    );

    const cfg: PersonalWorkerConfig = {
      version: 1,
      serverUrl: 'https://cloud.example.com',
      nodeId: 'pwn_1234567890abcdef',
      deviceToken: 'qw_wrk_pwn_1234567890abcdef.secret',
      displayName: 'Test Machine',
      allowedRoots,
      allowShell: true,
    };
    await savePersonalWorkerConfig(cfg, configPath);

    if (process.platform !== 'win32') {
      const stat = await fs.stat(configPath);
      expect(stat.mode & 0o777).toBe(0o600);
    }

    const loaded = await loadPersonalWorkerConfig(configPath);
    expect(loaded).toEqual(cfg);
  });

  it('enforces allowedRoots containment and blocks symlink escapes', async () => {
    const base = await makeTempDir('pw-roots-');
    const allowedDir = path.join(base, 'allowed');
    const nestedDir = path.join(allowedDir, 'repo');
    const outsideDir = path.join(base, 'outside');
    const escapeLink = path.join(allowedDir, 'escape-link');
    await fs.mkdir(nestedDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.symlink(outsideDir, escapeLink);

    const ok = await evaluateDirectoryAccess(nestedDir, [allowedDir]);
    expect(ok).toEqual({
      exists: true,
      isDirectory: true,
      allowed: true,
      canonicalPath: nestedDir,
    });

    const deniedOutside = await evaluateDirectoryAccess(outsideDir, [
      allowedDir,
    ]);
    expect(deniedOutside.allowed).toBe(false);
    expect(deniedOutside.reason).toBe('outside_allowed_roots');

    const deniedSymlink = await evaluateDirectoryAccess(escapeLink, [
      allowedDir,
    ]);
    expect(deniedSymlink.allowed).toBe(false);
    expect(deniedSymlink.reason).toBe('outside_allowed_roots');
  });

  it('rejects allowShell over non-loopback http even with allowInsecureHttp and advertises only files/1 in file-only mode (Thread #5)', () => {
    expect(
      normalizeServerUrl('http://agent.example.invalid/managed', true),
    ).toBe('http://agent.example.invalid/managed');
    const insecureShellConfig: PersonalWorkerConfig = {
      version: 1,
      serverUrl: 'http://agent.example.invalid/managed',
      nodeId: 'pwn_http_shell',
      deviceToken: 'qw_wrk_pwn_http_shell.secret',
      displayName: 'NAT Box',
      allowedRoots: ['/tmp'],
      allowShell: true,
      allowInsecureHttp: true,
    };
    expect(
      () =>
        new PersonalWorkerAgent({
          config: insecureShellConfig,
          clientVersion: '0.31.0',
          transport: 'http',
        }),
    ).toThrow(/Shell execution requires HTTPS/);

    const fileOnlyAgent = new PersonalWorkerAgent({
      config: { ...insecureShellConfig, allowShell: false },
      clientVersion: '0.31.0',
      transport: 'http',
    });
    expect(fileOnlyAgent.capabilities()).toEqual(['files/1']);
    expect(fileOnlyAgent.capabilities(true)).toEqual(['files/1']);

    // Loopback http and HTTPS still allow shell capabilities.
    const loopbackAgent = new PersonalWorkerAgent({
      config: {
        ...insecureShellConfig,
        serverUrl: 'http://127.0.0.1:8080',
      },
      clientVersion: '0.31.0',
      transport: 'http',
    });
    expect(loopbackAgent.capabilities()).toEqual([
      'files/1',
      'fg-shell/1',
      'bg-shell/1',
    ]);
  });

  it('provisions a real managed-context/1 worker, proxies attest, enforces allowShell, and stops cleanly', async () => {
    const base = await makeTempDir('pw-agent-');
    const allowedDir = path.join(base, 'work');
    const repoDir = path.join(allowedDir, 'demo');
    const outsideDir = path.join(base, 'secret');
    await fs.mkdir(repoDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    const agent = new PersonalWorkerAgent({
      config: {
        version: 1,
        serverUrl: 'https://cloud.example.com',
        nodeId: 'pwn_test1234',
        deviceToken: 'qw_wrk_pwn_test1234.token',
        displayName: 'Dev Mac',
        allowedRoots: [allowedDir],
        allowShell: false,
      },
      clientVersion: '0.31.0',
    });

    try {
      // 1. Directory probe allowed vs outside
      const probeOk = await agent.handleRequest({
        requestId: 'req-1',
        kind: 'PROBE_DIR',
        method: 'POST',
        path: '/probe-directory',
        headers: {},
        body: JSON.stringify({ path: repoDir }),
      });
      expect(probeOk.status).toBe(200);
      expect(JSON.parse(probeOk.body ?? '{}')).toMatchObject({
        exists: true,
        isDirectory: true,
        allowed: true,
        canonicalPath: repoDir,
      });

      const registerDenied = await agent.handleRequest({
        requestId: 'req-2',
        kind: 'REGISTER_STORAGE',
        method: 'POST',
        path: '/register-storage',
        headers: {},
        body: JSON.stringify({ path: outsideDir }),
      });
      expect(registerDenied.status).toBe(403);
      expect(registerDenied.errorCode).toBe('local_policy_denied');

      const registerOk = await agent.handleRequest({
        requestId: 'req-3',
        kind: 'REGISTER_STORAGE',
        method: 'POST',
        path: '/register-storage',
        headers: {},
        body: JSON.stringify({ path: repoDir }),
      });
      expect(registerOk.status).toBe(200);
      expect(JSON.parse(registerOk.body ?? '{}')).toMatchObject({
        allowed: true,
        canonicalRoot: repoDir,
      });

      // 2. Provision real local managed-context/1 worker
      const runtimeInstanceId = 'rt-personal-1';
      const runtimeIncarnation = 'inc-personal-1';
      const leaseId = 'lease-personal-1';
      const provisionRequestId = 'prov-personal-1';
      const token = 'secret-lease-token-1';
      const boot = {
        type: 'boot',
        version: 2,
        managedContext: 'managed-context/1',
        runtimeInstanceId,
        runtimeIncarnation,
        leaseId,
        provisionRequestId,
        epoch: 1,
        token,
        tenantId: 'tenant-1',
        workspaceId: 'ws-1',
        workspaceGeneration: '1',
        storageId: 'pw-storage-1',
        isolationClass: 'session',
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
        mountRoot: repoDir,
      };

      const provReply = await agent.handleRequest({
        requestId: 'req-4',
        kind: 'PROVISION',
        method: 'POST',
        path: '/provision',
        headers: {},
        body: JSON.stringify({ canonicalRoot: repoDir, boot }),
      });
      expect(provReply.status).toBe(200);
      expect(JSON.parse(provReply.body ?? '{}')).toMatchObject({
        runtimeInstanceId,
        runtimeIncarnation,
        leaseId,
        epoch: 1,
      });

      // 3. Proxy /internal/managed-runtime/v3/attest to loopback worker
      const attestReply = await agent.handleRequest({
        requestId: 'req-5',
        kind: 'RUNTIME_HTTP',
        method: 'POST',
        path: '/internal/managed-runtime/v3/attest',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-Qwen-Managed-Lease-Id': leaseId,
          'X-Qwen-Managed-Lease-Epoch': '1',
          'X-Qwen-Personal-Runtime-Instance': runtimeInstanceId,
        },
        body: JSON.stringify({
          protocolVersion: 3,
          managedContext: 'managed-context/1',
          provisionRequestId,
          tenantId: 'tenant-1',
          workspaceId: 'ws-1',
          workspaceGeneration: '1',
          storageId: 'pw-storage-1',
          mountRoot: repoDir,
          isolationClass: 'session',
          capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
        }),
      });
      expect(attestReply.status).toBe(200);
      expect(attestReply.headers['cache-control']).toBe('no-store');
      expect(JSON.parse(attestReply.body ?? '{}')).toMatchObject({
        runtimeInstanceId,
        runtimeIncarnation,
        leaseId,
      });

      // 4. Local allowShell=false policy blocks shell execution before touching worker
      const shellDenied = await agent.handleRequest({
        requestId: 'req-6',
        kind: 'RUNTIME_HTTP',
        method: 'POST',
        path: '/internal/managed-runtime/v2/tools/execute',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-Qwen-Managed-Lease-Id': leaseId,
          'X-Qwen-Managed-Lease-Epoch': '1',
          'X-Qwen-Personal-Runtime-Instance': runtimeInstanceId,
        },
        body: JSON.stringify({
          toolName: 'run_shell_command',
          input: { command: 'id' },
        }),
      });
      expect(shellDenied.status).toBe(403);
      expect(shellDenied.errorCode).toBe('local_policy_denied');

      // 5. Observe alive -> stop -> observe absent
      const obsAlive = await agent.handleRequest({
        requestId: 'req-7',
        kind: 'OBSERVE',
        method: 'POST',
        path: '/observe',
        headers: {},
        body: JSON.stringify({ runtimeInstanceId }),
      });
      expect(JSON.parse(obsAlive.body ?? '{}')).toMatchObject({
        state: 'alive',
      });

      const stopReply = await agent.handleRequest({
        requestId: 'req-8',
        kind: 'OBSERVE',
        method: 'POST',
        path: '/stop',
        headers: {},
        body: JSON.stringify({ runtimeInstanceId }),
      });
      expect(stopReply.status).toBe(200);

      const obsAbsent = await agent.handleRequest({
        requestId: 'req-9',
        kind: 'OBSERVE',
        method: 'POST',
        path: '/observe',
        headers: {},
        body: JSON.stringify({ runtimeInstanceId }),
      });
      expect(JSON.parse(obsAbsent.body ?? '{}')).toMatchObject({
        state: 'absent',
      });
    } finally {
      await agent.close();
    }
  });

  it('keeps a second worker on the same device from reporting another worker runtime absent', async () => {
    const base = await makeTempDir('pw-two-workers-');
    const allowedDir = path.join(base, 'work');
    const repoDir = path.join(allowedDir, 'demo');
    await fs.mkdir(repoDir, { recursive: true });
    const config: PersonalWorkerConfig = {
      version: 1,
      serverUrl: 'https://cloud.example.com',
      nodeId: 'pwn_two_workers',
      deviceToken: 'qw_wrk_pwn_two_workers.token',
      displayName: 'Shared Box',
      allowedRoots: [allowedDir],
      allowShell: false,
    };
    const first = new PersonalWorkerAgent({
      config,
      clientVersion: '0.31.0',
    });
    const second = new PersonalWorkerAgent({
      config: { ...config, allowShell: true },
      clientVersion: '0.31.0',
    });
    const runtimeInstanceId = 'rt-two-workers-1';
    const runtimeIncarnation = 'inc-two-workers-1';
    const boot = {
      type: 'boot',
      version: 2,
      managedContext: 'managed-context/1',
      runtimeInstanceId,
      runtimeIncarnation,
      leaseId: 'lease-two-workers-1',
      provisionRequestId: 'prov-two-workers-1',
      epoch: 1,
      token: 'secret-lease-token-two-workers',
      tenantId: 'tenant-two-workers',
      workspaceId: 'ws-two-workers',
      workspaceGeneration: '1',
      storageId: 'pw-two-workers',
      isolationClass: 'session',
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      mountRoot: repoDir,
    };
    try {
      const provisioned = await first.handleRequest({
        requestId: 'req-two-1',
        kind: 'PROVISION',
        method: 'POST',
        path: '/provision',
        headers: {},
        body: JSON.stringify({ canonicalRoot: repoDir, boot }),
      });
      expect(provisioned.status).toBe(200);

      const duplicate = await second.handleRequest({
        requestId: 'req-two-2',
        kind: 'PROVISION',
        method: 'POST',
        path: '/provision',
        headers: {},
        body: JSON.stringify({ canonicalRoot: repoDir, boot }),
      });
      expect(duplicate.status).toBe(409);
      expect(duplicate.errorCode).toBe('runtime_instance_not_available');

      const observedBySecond = await second.handleRequest({
        requestId: 'req-two-3',
        kind: 'OBSERVE',
        method: 'POST',
        path: '/observe',
        headers: {},
        body: JSON.stringify({ runtimeInstanceId }),
      });
      expect(observedBySecond.status).toBe(200);
      expect(JSON.parse(observedBySecond.body ?? '{}')).toMatchObject({
        state: 'alive',
        runtimeInstanceId,
        runtimeIncarnation,
      });

      const attestBySecond = await second.handleRequest({
        requestId: 'req-two-3a',
        kind: 'RUNTIME_HTTP',
        method: 'POST',
        path: '/internal/managed-runtime/v3/attest',
        headers: {
          Authorization: `Bearer ${boot.token}`,
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-Qwen-Managed-Lease-Id': boot.leaseId,
          'X-Qwen-Managed-Lease-Epoch': '1',
          'X-Qwen-Personal-Runtime-Instance': runtimeInstanceId,
        },
        body: JSON.stringify({
          protocolVersion: 3,
          managedContext: 'managed-context/1',
          provisionRequestId: boot.provisionRequestId,
          tenantId: boot.tenantId,
          workspaceId: boot.workspaceId,
          workspaceGeneration: boot.workspaceGeneration,
          storageId: boot.storageId,
          mountRoot: repoDir,
          isolationClass: 'session',
          capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
        }),
      });
      expect(attestBySecond.status).toBe(200);
      expect(attestBySecond.headers['cache-control']).toBe('no-store');
      expect(JSON.parse(attestBySecond.body ?? '{}')).toMatchObject({
        runtimeInstanceId,
        runtimeIncarnation,
        leaseId: boot.leaseId,
      });

      const shellDeniedByOwner = await second.handleRequest({
        requestId: 'req-two-3b',
        kind: 'RUNTIME_HTTP',
        method: 'POST',
        path: '/internal/managed-runtime/v2/tools/execute',
        headers: {
          Authorization: `Bearer ${boot.token}`,
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-Qwen-Managed-Lease-Id': boot.leaseId,
          'X-Qwen-Managed-Lease-Epoch': '1',
          'X-Qwen-Personal-Runtime-Instance': runtimeInstanceId,
        },
        body: JSON.stringify({
          toolName: 'run_shell_command',
          input: { command: 'id' },
        }),
      });
      expect(shellDeniedByOwner.status).toBe(403);
      expect(shellDeniedByOwner.errorCode).toBe('local_policy_denied');

      const stopFromSecond = await second.handleRequest({
        requestId: 'req-two-4',
        kind: 'OBSERVE',
        method: 'POST',
        path: '/stop',
        headers: {},
        body: JSON.stringify({ runtimeInstanceId }),
      });
      expect(stopFromSecond.status).toBe(503);
      expect(stopFromSecond.errorCode).toBe('runtime_presence_unverified');

      const stoppedByOwner = await first.handleRequest({
        requestId: 'req-two-5',
        kind: 'OBSERVE',
        method: 'POST',
        path: '/stop',
        headers: {},
        body: JSON.stringify({ runtimeInstanceId }),
      });
      expect(stoppedByOwner.status).toBe(200);

      const absentAfterOwnerStop = await second.handleRequest({
        requestId: 'req-two-6',
        kind: 'OBSERVE',
        method: 'POST',
        path: '/observe',
        headers: {},
        body: JSON.stringify({ runtimeInstanceId }),
      });
      expect(absentAfterOwnerStop.status).toBe(200);
      expect(JSON.parse(absentAfterOwnerStop.body ?? '{}')).toMatchObject({
        state: 'absent',
        runtimeInstanceId,
      });
    } finally {
      await first.close();
      await second.close();
    }
  });

  it('automatically falls back from blocked WSS upgrade to HTTPS long-poll without terminal/1', async () => {
    const base = await makeTempDir('pw-fallback-');
    const allowedDir = path.join(base, 'work');
    await fs.mkdir(allowedDir, { recursive: true });

    const seenCaps: string[][] = [];
    const controller = new AbortController();
    const server = http.createServer((req, res) => {
      if (req.url === '/v1/worker/v1/stream') {
        res.statusCode = 403;
        res.end('proxy blocks websocket');
        return;
      }
      if (req.url === '/v1/worker/v1/poll' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            capabilities?: string[];
          };
          if (Array.isArray(parsed.capabilities)) {
            seenCaps.push(parsed.capabilities);
          }
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ nodeId: 'pwn_fb', requests: [] }));
          controller.abort();
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const logs: string[] = [];
    const agent = new PersonalWorkerAgent({
      config: {
        version: 1,
        serverUrl: `http://127.0.0.1:${port}`,
        nodeId: 'pwn_fb',
        deviceToken: 'qw_wrk_pwn_fb.secret',
        displayName: 'Proxy Box',
        allowedRoots: [allowedDir],
        allowShell: true,
      },
      clientVersion: '0.31.0',
      transport: 'auto',
      pollWaitMillis: 0,
      onLog: (line) => logs.push(line),
    });
    try {
      expect(agent.capabilities(true)).toEqual([
        'files/1',
        'fg-shell/1',
        'bg-shell/1',
        'terminal/1',
      ]);
      expect(agent.capabilities(false)).toEqual([
        'files/1',
        'fg-shell/1',
        'bg-shell/1',
      ]);
      await agent.start(controller.signal);
      expect(
        logs.some((l) => l.includes('falling back to HTTPS long-poll')),
      ).toBe(true);
      expect(seenCaps).toHaveLength(1);
      expect(seenCaps[0]).toEqual(['files/1', 'fg-shell/1', 'bg-shell/1']);
      expect(seenCaps[0]).not.toContain('terminal/1');
    } finally {
      await agent.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('refuses expired relayed requests before local execution (Thread #5)', async () => {
    const base = await makeTempDir('pw-expired-');
    const allowedDir = path.join(base, 'work');
    await fs.mkdir(allowedDir, { recursive: true });
    const agent = new PersonalWorkerAgent({
      config: {
        version: 1,
        serverUrl: 'https://cloud.example.com',
        nodeId: 'pwn_exp',
        deviceToken: 'qw_wrk_pwn_exp.secret',
        displayName: 'Expired Box',
        allowedRoots: [allowedDir],
        allowShell: true,
      },
      clientVersion: '0.31.0',
    });
    try {
      const reply = await agent.handleRequest({
        requestId: 'req-expired-1',
        kind: 'PROBE_DIR',
        method: 'POST',
        path: '/probe-directory',
        headers: {},
        body: JSON.stringify({ path: allowedDir }),
        expiresAt: Date.now() - 5_000,
      });
      expect(reply.status).toBe(504);
      expect(reply.errorCode).toBe('personal_worker_request_expired');
    } finally {
      await agent.close();
    }
  });

  it('publishes tool outputs through public /v1/worker/v1/sessions/... with Bearer auth (Thread #6)', async () => {
    const seenRequests: Array<{
      url: string;
      auth?: string;
      pubToken?: string;
    }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        seenRequests.push({
          url: req.url ?? '',
          auth: req.headers['authorization'],
          pubToken: req.headers['x-qwen-tool-publication-token'] as
            | string
            | undefined,
        });
        const digest = createHash('sha256').update(body).digest('hex');
        res.setHeader('Content-Type', 'application/json');
        if (req.url?.includes('/segments/')) {
          res.end(
            JSON.stringify({
              state: 'COMMITTED',
              ordinal: 0,
              byteLength: body.byteLength,
              digest,
            }),
          );
          return;
        }
        if (req.url?.includes('/seal')) {
          res.end(
            JSON.stringify({
              state: 'COMMITTED',
              segmentCount: 1,
              byteLength: 5,
              digest,
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            state: 'COMMITTED',
            producerPhase: 'FINISHED',
            terminal: { byteLength: body.byteLength, digest },
          }),
        );
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const publisher = new RemoteShellResultPublisher({
        publicBaseUrl: `http://127.0.0.1:${port}/managed`,
        bearerToken: 'qw_wrk_pub_device.secret',
      });
      const boot = {
        type: 'boot' as const,
        version: 2 as const,
        managedContext: 'managed-context/1' as const,
        runtimeInstanceId: 'rt-pub-1',
        runtimeIncarnation: 'inc-pub-1',
        leaseId: 'lease-pub-1',
        provisionRequestId: 'prov-pub-1',
        epoch: 1,
        token: 'lease-tok-1',
        tenantId: 'tenant-pub',
        workspaceId: 'ws-pub',
        workspaceGeneration: '1',
        storageId: 'pw-pub',
        isolationClass: 'session' as const,
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
        mountRoot: '/tmp',
      };
      const argsHex = createHash('sha256')
        .update('{"cmd":"echo"}')
        .digest('hex');
      const argsDigest = `sha256:${argsHex}`;
      const pubToken = 'A'.repeat(43);
      const installPayload = {
        protocolVersion: 3,
        publication: 'managed-tool-publication/1',
        publicationId: 'pub-1',
        publicationToken: pubToken,
        serviceBaseUrl: 'http://127.0.0.1:1',
        binding: {
          publication: 'managed-tool-publication/1',
          publicationId: 'pub-1',
          sessionKey: {
            tenantId: 'tenant-pub',
            workspaceId: 'ws-pub',
            sessionId: 'sess-pub',
          },
          turnId: 'turn-1',
          executionCallId: 'exec-1',
          modelCallId: 'call-1',
          runtimeBindingId: 'bind-pub-1',
          captureId: 'cap-1',
          captureScope: 'process_pipes',
          capturePolicy: 'complete_required',
          bindingGeneration: '1',
          revision: 1,
          argsRef: {
            kind: 'managed-tool-input',
            resourceId: 'res-args-1',
            schemaVersion: 1,
            digest: argsHex,
            byteLength: 14,
          },
          requestDigest: argsDigest,
          writerId: 'writer-1',
          writerGeneration: 1,
          activationId: 'act-1',
          activationEpoch: 1,
          intentSequence: 1,
          checkpointRef: {
            kind: 'managed-checkpoint',
            resourceId: 'res-cp-1',
            schemaVersion: 1,
            digest: argsHex,
            byteLength: 14,
          },
          reference: {
            sessionId: 'sess-pub',
            promptId: 'prompt-1',
            callId: 'call-1',
            argsDigest,
          },
        },
      };

      // Thread #4: failed client construction must not leave an orphaned grant
      const badPublisher = new RemoteShellResultPublisher({
        publicBaseUrl: 'http://evil.example.invalid/managed',
        bearerToken: 'qw_wrk_pub_device.secret',
      });
      expect(() => badPublisher.install(installPayload, boot)).toThrow(
        /Publication service URL is invalid/,
      );
      expect(() =>
        badPublisher.prepare({
          reference: {
            sessionId: 'sess-pub',
            promptId: 'prompt-1',
            callId: 'call-1',
            argsDigest,
          },
          capture: {
            tenantId: 'tenant-pub',
            sessionId: 'sess-pub',
            turnId: 'turn-1',
            executionCallId: 'exec-1',
            bindingGeneration: '1',
            capturePolicy: 'complete_required',
          },
        }),
      ).toThrow(/grant is missing/);

      // Thread #1: outer HTTP route gate must admit /internal/managed-runtime/v3/publications:install
      const { startManagedRuntimeAttestationWorker } = await import(
        '../serve/managed-runtime-attestation-worker.js'
      );
      const gateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-pw-gate-'));
      const gateBoot = { ...boot, mountRoot: gateDir };
      const workerHandle = await startManagedRuntimeAttestationWorker(
        gateBoot,
        publisher,
      );
      try {
        const installRes = await fetch(
          `${workerHandle.ready.url}/internal/managed-runtime/v3/publications:install`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
              Authorization: `Bearer ${gateBoot.token}`,
              'X-Qwen-Managed-Lease-Id': gateBoot.leaseId,
              'X-Qwen-Managed-Lease-Epoch': String(gateBoot.epoch),
            },
            body: JSON.stringify(installPayload),
          },
        );
        expect(installRes.status).toBe(200);
      } finally {
        await workerHandle.close();
        await fs.rm(gateDir, { recursive: true, force: true });
      }

      const prepared = await publisher.prepare({
        reference: {
          sessionId: 'sess-pub',
          promptId: 'prompt-1',
          callId: 'call-1',
          argsDigest,
        },
        capture: {
          tenantId: 'tenant-pub',
          sessionId: 'sess-pub',
          turnId: 'turn-1',
          executionCallId: 'exec-1',
          bindingGeneration: '1',
          capturePolicy: 'complete_required',
        },
      });
      prepared.sink.setStarted(12345);
      await prepared.sink.write('stdout', Buffer.from('hello'));
      await prepared.sink.finish('stdout', true);
      expect(seenRequests.length).toBeGreaterThanOrEqual(1);
      expect(seenRequests[0].url).toContain(
        '/managed/v1/worker/v1/sessions/sess-pub/publications/pub-1/segments/stdout/0?workspaceId=ws-pub',
      );
      expect(seenRequests[0].url).not.toContain('/internal/');
      expect(seenRequests[0].auth).toBe('Bearer qw_wrk_pub_device.secret');
      expect(seenRequests[0].pubToken).toBe(pubToken);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('buffers pre-open terminal.data and terminal.close frames until local PTY opens (Thread #7)', async () => {
    const receivedByLocalPty: string[] = [];
    const localPtyServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    const cloudStreamServer = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      handleProtocols: () => 'qwen-ws',
    });
    await Promise.all([
      new Promise<void>((resolve) => localPtyServer.once('listening', resolve)),
      new Promise<void>((resolve) =>
        cloudStreamServer.once('listening', resolve),
      ),
    ]);
    const localAddr = localPtyServer.address();
    const cloudAddr = cloudStreamServer.address();
    const localPort =
      typeof localAddr === 'object' && localAddr ? localAddr.port : 0;
    const cloudPort =
      typeof cloudAddr === 'object' && cloudAddr ? cloudAddr.port : 0;

    const controller = new AbortController();
    const localClosed = new Promise<void>((resolve) => {
      localPtyServer.on('connection', (ptySocket) => {
        ptySocket.on('message', (data) => {
          receivedByLocalPty.push(data.toString('utf8'));
        });
        ptySocket.on('close', () => {
          resolve();
        });
      });
    });

    cloudStreamServer.on('connection', (workerSocket) => {
      workerSocket.on('message', (raw) => {
        const frame = JSON.parse(raw.toString('utf8')) as { type?: string };
        if (frame.type === 'hello') {
          workerSocket.send(
            JSON.stringify({
              type: 'welcome',
              nodeId: 'pwn_pty',
              connectionId: 'conn_pty',
            }),
          );
          workerSocket.send(
            JSON.stringify({
              type: 'terminal.open',
              channelId: 'ch-1',
              runtimeInstanceId: 'rt-pty',
              leaseToken: 'tok',
              leaseId: 'lease',
              leaseEpoch: 1,
              sessionId: 'sess-1',
              terminalId: 'term-1',
            }),
          );
          workerSocket.send(
            JSON.stringify({
              type: 'terminal.data',
              channelId: 'ch-1',
              encoding: 'utf8',
              data: '{"type":"resize","cols":120,"rows":40}',
            }),
          );
          workerSocket.send(
            JSON.stringify({
              type: 'terminal.data',
              channelId: 'ch-1',
              encoding: 'utf8',
              data: '{"type":"release"}',
            }),
          );
          workerSocket.send(
            JSON.stringify({
              type: 'terminal.close',
              channelId: 'ch-1',
              code: 1000,
            }),
          );
        } else if (frame.type === 'terminal.closed') {
          controller.abort();
        }
      });
    });

    const sessionPromise = runPersonalWorkerStreamSession({
      config: {
        version: 1,
        serverUrl: `http://127.0.0.1:${cloudPort}`,
        nodeId: 'pwn_pty',
        deviceToken: 'qw_wrk_pwn_pty.secret',
        displayName: 'PTY Box',
        allowedRoots: ['/tmp'],
        allowShell: true,
      },
      connectionId: 'conn_pty',
      agentBootId: 'boot_pty',
      clientVersion: '0.31.0',
      capabilities: ['files/1', 'fg-shell/1', 'bg-shell/1', 'terminal/1'],
      handleRequest: async () => ({
        connectionId: 'conn_pty',
        status: 200,
        headers: {},
      }),
      getRuntimeEndpoint: (id) =>
        id === 'rt-pty'
          ? { url: `http://127.0.0.1:${localPort}`, allowShell: true }
          : undefined,
      onLog: () => {},
      signal: controller.signal,
    });

    try {
      await localClosed;
      controller.abort();
      await sessionPromise;
      expect(receivedByLocalPty).toEqual([
        '{"type":"resize","cols":120,"rows":40}',
        '{"type":"release"}',
      ]);
    } finally {
      localPtyServer.close();
      cloudStreamServer.close();
    }
  });
});
