/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http, { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import * as tar from 'tar';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { compileManagedExtensionPackage } from '@qwen-code/qwen-code-core/extension/managed-package.js';
import { EditTool } from '@qwen-code/qwen-code-core/tools/edit.js';
import { WriteFileTool } from '@qwen-code/qwen-code-core/tools/write-file.js';
import {
  getSessionModel,
  getSessionProjectDir,
} from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import { ManagedToolSetCache } from './managed-tool-set-cache.js';
import type { ManagedContextBoot } from './managed-context-envelope.js';
import type { ManagedCsiMountReceipt } from './managed-csi-envelope.js';
import {
  MANAGED_CSI_FILE_PREFIX,
  parseManagedCsiFileBoot,
} from './managed-csi-file-envelope.js';
import { ManagedCsiMount } from './managed-csi-mount.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import {
  readManagedExternalBoot,
  type ManagedExternalContextBoot,
} from './managed-external-storage.js';
import { startManagedRuntimeAttestationWorker } from './managed-runtime-attestation-worker.js';
import {
  WORKSPACE_ACTIVATION_ROUTE,
  WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CONTEXT_CONFIG_REF,
  WORKSPACE_EXECUTION_PROFILE,
} from './managed-workspace-activation.js';
import { computeManagedContextDigest } from './managed-workspace-binding.js';

const nativeListen = Server.prototype.listen;

function sendPooledPost(
  origin: string,
  routePath: string,
  headers: Record<string, string>,
  body: string,
  agent: http.Agent,
) {
  const url = new URL(origin);
  return new Promise<{
    status: number | undefined;
    reusedSocket: boolean;
    keepAliveHeader: string | undefined;
  }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: routePath,
        method: 'POST',
        agent,
        headers: {
          ...headers,
          'content-length': String(Buffer.byteLength(body)),
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            reusedSocket: req.reusedSocket,
            keepAliveHeader:
              typeof res.headers['keep-alive'] === 'string'
                ? res.headers['keep-alive']
                : undefined,
          });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

function runtimeSessionKey(runtimeInstanceId: string, sessionId: string) {
  const digest = createHash('sha256').update(sessionId).digest('hex');
  return `${runtimeInstanceId}.${digest.slice(0, 32)}`;
}

describe('Managed worker keep-alive parity & extension asset cache release', () => {
  const closers: Array<() => Promise<void>> = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) {
      await close();
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'reuses a keep-alive connection after >1s idle on the external publication listener',
    async () => {
      const root = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-pub-ka-')),
      );
      tempDirs.push(root);
      const boot: ManagedExternalContextBoot = {
        type: 'boot',
        version: 2,
        managedContext: 'managed-context/1',
        token: 'pub-keepalive-token',
        leaseId: 'lease-pub-ka',
        epoch: 1,
        tenantId: 'tenant-pub-ka',
        workspaceId: 'workspace-pub-ka',
        workspaceGeneration: '1',
        runtimeInstanceId: 'runtime-pub-ka',
        runtimeIncarnation: 'incarnation-pub-ka',
        provisionRequestId: 'provision-pub-ka',
        isolationClass: 'session',
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
        storageId: 'external-storage-pub-ka',
        mountRoot: path.join(root, 'workspace'),
        storage: {
          kind: 'external',
          physicalKey: 'physical-pub-ka',
          aliasPath: '/external/workspace-pub-ka',
          mountRoot: path.join(root, 'workspace'),
          registrationRevision: 1,
        },
      };
      const { kind: _, ...storage } = boot.storage;
      fs.writeFileSync(
        path.join(root, 'registration.json'),
        JSON.stringify({ providerId: 'external-pub-ka', ...storage }),
        { mode: 0o600 },
      );
      const bootPath = path.join(root, 'boot.json');
      fs.writeFileSync(bootPath, JSON.stringify(boot), { mode: 0o600 });

      vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
        this: Server,
        ...args: unknown[]
      ) {
        const callback = args.find((arg) => typeof arg === 'function') as
          | (() => void)
          | undefined;
        return Reflect.apply(nativeListen, this, [
          0,
          '127.0.0.1',
          callback,
        ]) as Server;
      } as typeof Server.prototype.listen);

      const parsed = await readManagedExternalBoot(boot, bootPath);
      const worker = await startManagedRuntimeAttestationWorker(
        parsed,
        undefined,
        undefined,
        4096,
      );
      closers.push(worker.close);

      const publicationUrl = worker.ready.publication?.url;
      expect(publicationUrl).toBeDefined();
      expect(publicationUrl).not.toBe(worker.ready.url);

      const headers = {
        authorization: `Bearer ${boot.token}`,
        'cache-control': 'no-store',
        'content-type': 'application/json',
        'x-qwen-managed-lease-id': boot.leaseId,
        'x-qwen-managed-lease-epoch': String(boot.epoch),
        'x-qwen-managed-storage-revision': String(
          boot.storage.registrationRevision,
        ),
        'x-qwen-managed-runtime-incarnation': boot.runtimeIncarnation,
      };
      const body = JSON.stringify({ protocolVersion: 2 });
      const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

      try {
        const first = await sendPooledPost(
          publicationUrl!,
          '/internal/managed-runtime/v2/publication:read',
          headers,
          body,
          agent,
        );
        expect(first.status).toBe(409);
        expect(first.reusedSocket).toBe(false);
        expect(first.keepAliveHeader).toBe('timeout=60');

        await new Promise((resolve) => setTimeout(resolve, 1_500));

        const second = await sendPooledPost(
          publicationUrl!,
          '/internal/managed-runtime/v2/publication:read',
          headers,
          body,
          agent,
        );
        expect(second.status).toBe(409);
        expect(second.reusedSocket).toBe(true);
        expect(second.keepAliveHeader).toBe('timeout=60');

        const closeStart = performance.now();
        await worker.close();
        closers.pop();
        expect(performance.now() - closeStart).toBeLessThan(2_000);
      } finally {
        agent.destroy();
      }
    },
    15_000,
  );

  it('reuses a keep-alive connection after >1s idle on the managed CSI file worker', async () => {
    const fixture = JSON.parse(
      fs.readFileSync(
        new URL(
          './contracts/managed-csi-files-v2.fixtures.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as {
      boot: unknown;
      expectedPod: { uid: string; namespace: string; nodeName: string };
      attestationRequest: unknown;
      attestationResponse: { mount: ManagedCsiMountReceipt };
    };
    const boot = parseManagedCsiFileBoot(fixture.boot);
    vi.stubEnv('QWEN_POD_UID', fixture.expectedPod.uid);
    vi.stubEnv('QWEN_POD_NAMESPACE', fixture.expectedPod.namespace);
    vi.stubEnv('QWEN_NODE_NAME', fixture.expectedPod.nodeName);
    vi.spyOn(ManagedCsiMount.prototype, 'isAvailable', 'get').mockReturnValue(
      true,
    );
    vi.spyOn(ManagedCsiMount.prototype, 'observe').mockResolvedValue(
      fixture.attestationResponse.mount,
    );
    vi.spyOn(ManagedCsiMount.prototype, 'close').mockResolvedValue();
    vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
      this: Server,
    ) {
      return Reflect.apply(nativeListen, this, [0, '127.0.0.1']) as Server;
    });

    const worker = await startManagedRuntimeAttestationWorker(
      boot,
      undefined,
      undefined,
      4096,
    );
    closers.push(worker.close);

    const headers = {
      authorization: `Bearer ${boot.context.token}`,
      'cache-control': 'no-store',
      'content-type': 'application/json',
      'x-qwen-managed-lease-id': boot.context.leaseId,
      'x-qwen-managed-lease-epoch': String(boot.context.epoch),
    };
    const body = JSON.stringify(fixture.attestationRequest);
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

    try {
      const first = await sendPooledPost(
        worker.ready.context.url,
        `${MANAGED_CSI_FILE_PREFIX}/attest`,
        headers,
        body,
        agent,
      );
      expect(first.status).toBe(200);
      expect(first.reusedSocket).toBe(false);
      expect(first.keepAliveHeader).toBe('timeout=60');

      await new Promise((resolve) => setTimeout(resolve, 1_500));

      const second = await sendPooledPost(
        worker.ready.context.url,
        `${MANAGED_CSI_FILE_PREFIX}/attest`,
        headers,
        body,
        agent,
      );
      expect(second.status).toBe(200);
      expect(second.reusedSocket).toBe(true);
      expect(second.keepAliveHeader).toBe('timeout=60');

      const closeStart = performance.now();
      await worker.close();
      closers.pop();
      expect(performance.now() - closeStart).toBeLessThan(2_000);
    } finally {
      agent.destroy();
    }
  }, 15_000);

  it.skipIf(process.platform === 'win32')(
    'evicts extension-asset cache entries when their runtime session is released',
    async () => {
      const fixtures = JSON.parse(
        fs.readFileSync(
          path.join(
            path.dirname(fileURLToPath(import.meta.url)),
            'contracts',
            'managed-context-v1.fixtures.json',
          ),
          'utf8',
        ),
      ) as { boot: ManagedContextBoot };
      const baseBoot = fixtures.boot;
      const root = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ext-release-ws-')),
      );
      const cacheDir = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ext-release-cache-')),
      );
      tempDirs.push(root, cacheDir);
      fs.mkdirSync(path.join(root, 'services/api'), { recursive: true });

      const pkgSource = path.join(cacheDir, 'pkg-source');
      fs.mkdirSync(pkgSource, { recursive: true });
      fs.writeFileSync(
        path.join(pkgSource, 'qwen-extension.json'),
        JSON.stringify({ name: 'release-ext', version: '1.0.0' }),
      );
      fs.writeFileSync(
        path.join(pkgSource, 'resource.txt'),
        'extension-release-marker',
      );
      const compiled = await compileManagedExtensionPackage(pkgSource, {
        target: {
          platform: process.platform as 'linux' | 'darwin',
          arch: process.arch as 'x64' | 'arm64',
        },
        resolveRecipes: false,
      });
      const archive = path.join(cacheDir, 'upload.tgz');
      await tar.c({ cwd: pkgSource, file: archive, gzip: true }, [
        'qwen-extension.json',
        'resource.txt',
      ]);
      const archiveBytes = fs.readFileSync(archive);
      const pin = {
        extensionId: 'ext-one',
        packageRevision: 1,
        packageDigest: createHash('sha256').update(archiveBytes).digest('hex'),
        settingsRevision: 1,
      };

      const workerBoot: ManagedContextBoot = {
        ...baseBoot,
        mountRoot: root,
        capabilityDigest: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
        managedExtensions: {
          enabled: true,
          mode: 'developer-process-group',
          cacheDirectory: cacheDir,
        },
      };
      const worker = await startManagedRuntimeAttestationWorker(workerBoot);
      closers.push(worker.close);
      const origin = worker.ready.url;
      const headers = {
        authorization: `Bearer ${workerBoot.token}`,
        'cache-control': 'no-store',
        'content-type': 'application/json',
        'x-qwen-managed-lease-id': workerBoot.leaseId,
        'x-qwen-managed-lease-epoch': String(workerBoot.epoch),
      };
      const postJson = (routePath: string, payload: unknown) =>
        fetch(`${origin}${routePath}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
        });

      const uploaded = await fetch(
        `${origin}/internal/managed-runtime/v3/extensions/packages/${pin.packageDigest}`,
        {
          method: 'PUT',
          headers: { ...headers, 'content-type': 'application/gzip' },
          body: archiveBytes,
        },
      );
      expect(uploaded.status).toBe(200);

      const runtimeSessionId = '550e8400-e29b-41d4-a716-446655440901';
      const harnessSessionId = '550e8400-e29b-41d4-a716-446655440902';
      const binding = {
        tenantId: workerBoot.tenantId,
        workspaceId: workerBoot.workspaceId,
        workspaceGeneration: workerBoot.workspaceGeneration,
        storageId: workerBoot.storageId,
        cwdRelative: 'services/api',
        contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
        contextRevision: '1',
      };
      const contextDigest = computeManagedContextDigest(binding);

      const operationId = randomUUID();
      const command = {
        operationId,
        actorKey: 'a'.repeat(64),
        expectedRevision: 0,
        extensions: [pin],
      };
      const control = (operation: Record<string, unknown>) =>
        postJson('/internal/managed-runtime/v3/extensions', {
          protocolVersion: 1,
          sessionKey: {
            tenantId: workerBoot.tenantId,
            workspaceId: workerBoot.workspaceId,
            sessionId: harnessSessionId,
          },
          contextBinding: binding,
          operation,
        });
      expect(
        (
          await control({
            kind: 'extension-prepare',
            operationId,
            command,
            expectedRevision: 0,
            extensions: [pin],
            baseMcpServers: [],
            baseHookCatalog: null,
            settings: { [pin.extensionId]: {} },
            toolProfile: WORKSPACE_EXECUTION_PROFILE,
            packageManifests: { [pin.extensionId]: compiled.manifest },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await control({
            kind: 'extension-activate',
            operationId,
            expectedRevision: 0,
            revision: 1,
          })
        ).status,
      ).toBe(200);

      expect(
        (
          await postJson('/internal/managed-runtime/v3/context', {
            protocolVersion: 3,
            managedContext: 'managed-context/1',
            operationId: `install-${runtimeSessionId}`,
            sessionId: runtimeSessionId,
            contextDigest,
            binding,
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await postJson(WORKSPACE_ACTIVATION_ROUTE.path, {
            protocolVersion: 1,
            sessionId: runtimeSessionId,
            operation: 'activate',
            profile: WORKSPACE_EXECUTION_PROFILE,
            contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
            contextDigest,
          })
        ).status,
      ).toBe(200);

      const execRes = await postJson('/internal/managed-runtime/v2/execute', {
        protocolVersion: 2,
        reference: {
          sessionId: runtimeSessionId,
          promptId: 'prompt-ext-1',
          callId: 'call-ext-1',
          argsDigest: 'd'.repeat(64),
        },
        toolName: 'read_file',
        input: {
          file_path: 'resource.txt',
          managedExtension: {
            harnessSessionId,
            configRevision: 1,
            pin,
          },
        },
      });
      expect(execRes.status).toBe(200);
      expect(JSON.stringify(await execRes.json())).toContain(
        'extension-release-marker',
      );

      const mainKey = runtimeSessionKey(
        workerBoot.runtimeInstanceId,
        runtimeSessionId,
      );
      const assetKey = runtimeSessionKey(
        workerBoot.runtimeInstanceId,
        `${harnessSessionId}/${pin.extensionId}`,
      );
      expect(getSessionProjectDir(mainKey)).toBeDefined();
      expect(getSessionProjectDir(assetKey)).toBeDefined();

      // Releasing the runtime session must evict both its main tool set and
      // any extension-asset tool sets cached during its lifetime.
      expect(
        (
          await postJson(WORKSPACE_ACTIVATION_ROUTE.path, {
            protocolVersion: 1,
            sessionId: runtimeSessionId,
            operation: 'release',
            profile: WORKSPACE_EXECUTION_PROFILE,
            contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
            contextDigest,
          })
        ).status,
      ).toBe(200);

      expect(getSessionProjectDir(mainKey)).toBeUndefined();
      expect(getSessionModel(mainKey)).toBeUndefined();
      expect(getSessionProjectDir(assetKey)).toBeUndefined();
      expect(getSessionModel(assetKey)).toBeUndefined();
    },
    30_000,
  );

  it('does not retain per-file commitAttribution or fileReadCache state across write_file and edit calls', async () => {
    const ws = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-write-retention-')),
    );
    tempDirs.push(ws);
    const cache = new ManagedToolSetCache();
    const caSpy = vi.spyOn(Config.prototype, 'getCommitAttributionService');
    const controller = new AbortController();
    try {
      const toolSet = cache.getOrCreate({
        sessionId: 'write-retention-session',
        directory: ws,
        workspaceRoot: ws,
        resident: false,
      });
      const writeTool = toolSet.tools.get(WriteFileTool.Name) as WriteFileTool;
      const editTool = toolSet.tools.get(EditTool.Name) as EditTool;

      for (let i = 0; i < 20; i += 1) {
        const target = path.join(ws, `file-${i}.txt`);
        await writeTool.buildAndExecute(
          { file_path: target, content: `v1-${i}` },
          controller.signal,
        );
        await editTool.buildAndExecute(
          { file_path: target, old_string: `v1-${i}`, new_string: `v2-${i}` },
          controller.signal,
        );
        expect(fs.readFileSync(target, 'utf8')).toBe(`v2-${i}`);
      }

      const cachedConfig = caSpy.mock.contexts[0] as Config | undefined;
      expect(cachedConfig).toBeDefined();
      expect(
        cachedConfig!.getCommitAttributionService().getAttributions().size,
      ).toBe(0);
      const internalFileReadCache =
        cachedConfig!.getFileReadCache() as unknown as {
          byInode: Map<string, unknown>;
        };
      expect(internalFileReadCache.byInode.size).toBe(0);
    } finally {
      cache.clear();
    }
  });
});
