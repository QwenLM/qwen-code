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
import { PersonalWorkerAgent } from './personal-worker-agent.js';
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
});
