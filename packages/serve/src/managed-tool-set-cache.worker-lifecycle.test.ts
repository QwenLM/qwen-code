/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http, { Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as tar from 'tar';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compileManagedExtensionPackage } from '@qwen-code/qwen-code-core/extension/managed-package.js';
import { EditTool } from '@qwen-code/qwen-code-core/tools/edit.js';
import { WriteFileTool } from '@qwen-code/qwen-code-core/tools/write-file.js';
import {
  getSessionModel,
  getSessionProjectDir,
} from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import * as managedToolSetCacheModule from './managed-tool-set-cache.js';
import {
  createAssetKeyPruner,
  ManagedToolSetCache,
} from './managed-tool-set-cache.js';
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
  createManagedToolSet,
  ManagedToolExecutor,
} from './managed-runtime-tool-executor.js';
import { ManagedWorkerToolConfig } from './managed-runtime-toolset.js';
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
      const realCreateAssetKeyPruner =
        managedToolSetCacheModule.createAssetKeyPruner;
      const prunerEvictions: string[] = [];
      const prunerSpy = vi
        .spyOn(managedToolSetCacheModule, 'createAssetKeyPruner')
        .mockImplementation((tracked) => {
          const prune = realCreateAssetKeyPruner(tracked);
          return (evictedKey) => {
            prunerEvictions.push(evictedKey);
            prune(evictedKey);
          };
        });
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
      expect(prunerSpy).toHaveBeenCalledTimes(1);
      const trackedAssetKeys = prunerSpy.mock.calls[0]?.[0];
      expect(trackedAssetKeys).toBeInstanceOf(Map);

      const mainKey = runtimeSessionKey(
        workerBoot.runtimeInstanceId,
        runtimeSessionId,
      );
      const assetKey = runtimeSessionKey(
        workerBoot.runtimeInstanceId,
        `${harnessSessionId}/${pin.extensionId}`,
      );
      // Read-only extension asset reads stay lazy on the base tool set.
      expect(getSessionProjectDir(mainKey)).toBeUndefined();
      expect(getSessionProjectDir(assetKey)).toBeDefined();
      expect(trackedAssetKeys?.get(runtimeSessionId)?.has(assetKey)).toBe(true);

      // Now touch the session's workspace file so mainKey is cached too.
      fs.writeFileSync(
        path.join(root, 'services/api/workspace.txt'),
        'workspace-marker',
      );
      const wsRes = await postJson('/internal/managed-runtime/v2/execute', {
        protocolVersion: 2,
        reference: {
          sessionId: runtimeSessionId,
          promptId: 'prompt-ws-1',
          callId: 'call-ws-1',
          argsDigest: 'e'.repeat(64),
        },
        toolName: 'read_file',
        input: { file_path: 'workspace.txt' },
      });
      expect(wsRes.status).toBe(200);
      expect(JSON.stringify(await wsRes.json())).toContain('workspace-marker');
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
      expect(trackedAssetKeys?.size).toBe(0);
      expect(prunerEvictions).toContain(assetKey);
    },
    30_000,
  );

  it('does not retain per-file commitAttribution or fileReadCache state across write_file and edit calls', async () => {
    const ws = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-write-retention-')),
    );
    tempDirs.push(ws);
    const cache = new ManagedToolSetCache();
    const caSpy = vi.spyOn(
      ManagedWorkerToolConfig.prototype,
      'getCommitAttributionService',
    );
    const controller = new AbortController();
    try {
      const toolSet = cache.getOrCreate({
        sessionId: 'write-retention-session',
        directory: ws,
        workspaceRoot: ws,
        resident: false,
      });
      const writeTool = (await toolSet.resolveTool!(
        WriteFileTool.Name,
      )) as WriteFileTool;
      const editTool = (await toolSet.resolveTool!(EditTool.Name)) as EditTool;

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

      const cachedConfig = caSpy.mock.contexts[0] as
        | ManagedWorkerToolConfig
        | undefined;
      expect(cachedConfig).toBeDefined();
      expect(
        cachedConfig!.getCommitAttributionService().getAttributions().size,
      ).toBe(0);
      expect(cachedConfig!.getFileReadCache().size()).toBe(0);
    } finally {
      cache.clear();
    }
  });

  it('preserves each in-flight v3 Shell session QWEN_CODE_PROJECT_DIR across LRU eviction in isolated subprocesses', () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-lru-project-dir-')),
    );
    tempDirs.push(root);
    const dirA = path.join(root, 'ws-a');
    const dirB = path.join(root, 'ws-b');
    fs.mkdirSync(dirA);
    fs.mkdirSync(dirB);
    fs.writeFileSync(path.join(dirA, 'a.txt'), 'alpha\n');
    fs.writeFileSync(path.join(dirB, 'b.txt'), 'beta\n');

    const serveDir = path.dirname(fileURLToPath(import.meta.url));
    const executorUrl = pathToFileURL(
      path.join(serveDir, 'managed-runtime-tool-executor.ts'),
    ).href;
    const cacheUrl = pathToFileURL(
      path.join(serveDir, 'managed-tool-set-cache.ts'),
    ).href;
    const runnerPath = path.join(root, 'lru-shell-probe.mjs');
    fs.writeFileSync(
      runnerPath,
      [
        `import path from 'node:path';`,
        `import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';`,
        `import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';`,
        `import { createManagedToolSet, ManagedToolExecutor } from ${JSON.stringify(executorUrl)};`,
        `import { ManagedToolSetCache } from ${JSON.stringify(cacheUrl)};`,
        `const [mode, dirA, dirB] = process.argv.slice(2);`,
        `const expectedDirA = new Storage(dirA).getProjectDir();`,
        `const expectedDirB = new Storage(dirB).getProjectDir();`,
        `const cache = mode === 'cached' ? new ManagedToolSetCache({ maxEntries: 1 }) : undefined;`,
        `let enterPrepare, releasePrepare;`,
        `const entered = new Promise((r) => { enterPrepare = r; });`,
        `const gate = new Promise((r) => { releasePrepare = r; });`,
        `const chunks = [];`,
        `const sink = {`,
        `  setStarted: () => {},`,
        `  write: async (s, c) => { if (s === 'stdout') chunks.push(Buffer.from(c)); },`,
        `  finish: async () => {},`,
        `  setProcessResult: () => {},`,
        `  setStopRequested: () => {},`,
        `  finalize: async (executionStatus, responseParts) => ({`,
        `    executionStatus, responseParts,`,
        `    capture: { captureStatus: 'complete', captureReason: null, manifest: null, previewTruncated: false, deliveryStatus: 'committed' },`,
        `  }),`,
        `};`,
        `const dirs = new Map([['session-A', dirA], ['session-B', dirB]]);`,
        `const executor = new ManagedToolExecutor(`,
        `  async (ref) => {`,
        `    const d = dirs.get(ref.sessionId);`,
        `    return mode === 'cached'`,
        `      ? cache.getOrCreate({ sessionId: ref.sessionId, directory: d, workspaceRoot: d, resident: false })`,
        `      : createManagedToolSet(d, ref.sessionId, d);`,
        `  },`,
        `  { async prepare() { enterPrepare(); await gate; return { identity: {}, sink }; } },`,
        `);`,
        `try {`,
        `  const inA = { file_path: path.join(dirA, 'a.txt') };`,
        `  await executor.execute({ sessionId: 'session-A', promptId: 'pa1', callId: 'ca1', argsDigest: managedToolDigest(inA) }, 'read_file', inA);`,
        `  const cmd = \`"\${process.execPath}" -e "process.stdout.write(JSON.stringify({sid:process.env.QWEN_CODE_SESSION_ID,dir:process.env.QWEN_CODE_PROJECT_DIR}))"\`;`,
        `  const inB = { command: cmd, is_background: false };`,
        `  const shellP = executor.executeV3({`,
        `    reference: { sessionId: 'session-B', promptId: 'pb1', callId: 'cb1', argsDigest: managedToolDigest(inB) },`,
        `    capture: { tenantId: 't1', sessionId: 'session-B', turnId: 'pb1', executionCallId: 'exec-b1', bindingGeneration: '1', capturePolicy: 'complete_required' },`,
        `    toolName: 'run_shell_command',`,
        `    input: inB,`,
        `  });`,
        `  await entered;`,
        `  await executor.execute({ sessionId: 'session-A', promptId: 'pa2', callId: 'ca2', argsDigest: managedToolDigest(inA) }, 'read_file', inA);`,
        `  releasePrepare();`,
        `  await shellP;`,
        `  const observed = JSON.parse(Buffer.concat(chunks).toString('utf8').trim());`,
        `  process.stdout.write(JSON.stringify({ observed, expectedDirA, expectedDirB }));`,
        `} finally {`,
        `  await executor.close();`,
        `  cache?.clear();`,
        `}`,
      ].join('\n'),
    );

    const childEnv = { ...process.env };
    delete childEnv['QWEN_CODE_SESSION_ID'];
    delete childEnv['QWEN_CODE_PROJECT_DIR'];

    for (const mode of ['uncached', 'cached'] as const) {
      const stdout = execFileSync(
        process.execPath,
        ['--import', 'tsx/esm', runnerPath, mode, dirA, dirB],
        {
          cwd: path.resolve(serveDir, '../../cli'),
          encoding: 'utf8',
          env: childEnv,
        },
      );
      const parsed = JSON.parse(stdout.trim()) as {
        observed: { sid: string; dir: string };
        expectedDirA: string;
        expectedDirB: string;
      };
      expect(parsed.expectedDirB).not.toBe(parsed.expectedDirA);
      expect(parsed.observed.sid).toBe('session-B');
      expect(parsed.observed.dir).toBe(parsed.expectedDirB);
    }
  }, 30_000);

  it('refreshes .qwenignore rules immediately on modification and deletion across cached hits', async () => {
    const runArm = async (mode: 'uncached' | 'cached') => {
      const ws = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), `qwen-ignore-refresh-${mode}-`)),
      );
      tempDirs.push(ws);
      const notesPath = path.join(ws, 'notes.txt');
      const draftPath = path.join(ws, 'draft.txt');
      const ignorePath = path.join(ws, '.qwenignore');
      const pinnedSec = Math.floor(Date.now() / 1000) - 10;
      fs.writeFileSync(notesPath, 'notes-content\n');
      fs.writeFileSync(draftPath, 'draft-content\n');
      fs.writeFileSync(ignorePath, 'notes.txt\n');
      fs.utimesSync(ignorePath, pinnedSec, pinnedSec);
      const beforeIgnoreStat = fs.statSync(ignorePath, { bigint: true });

      const cache = mode === 'cached' ? new ManagedToolSetCache() : undefined;
      const executor = new ManagedToolExecutor(async (ref) =>
        mode === 'cached'
          ? cache!.getOrCreate({
              sessionId: ref.sessionId,
              directory: ws,
              workspaceRoot: ws,
              resident: false,
            })
          : createManagedToolSet(ws, ref.sessionId, ws),
      );
      try {
        const sid = `ignore-session-${mode}`;
        const r1 = await executor.execute(
          {
            sessionId: sid,
            promptId: 'p1',
            callId: 'c1',
            argsDigest: '1'.repeat(64),
          },
          'read_file',
          { file_path: notesPath },
        );
        // Same byte length (10B) overwrite restoring the exact integer-second
        // timestamp so mtimeNs/mtimeMs/size/ino stay bit-for-bit identical even
        // on nanosecond-granularity filesystems (APFS, ext4).
        fs.writeFileSync(ignorePath, 'draft.txt\n');
        fs.utimesSync(ignorePath, pinnedSec, pinnedSec);
        const afterIgnoreStat = fs.statSync(ignorePath, { bigint: true });
        expect(afterIgnoreStat.size).toBe(beforeIgnoreStat.size);
        expect(afterIgnoreStat.ino).toBe(beforeIgnoreStat.ino);
        expect(afterIgnoreStat.mtimeNs).toBe(beforeIgnoreStat.mtimeNs);
        expect(afterIgnoreStat.mtimeMs).toBe(beforeIgnoreStat.mtimeMs);
        const r2Notes = await executor.execute(
          {
            sessionId: sid,
            promptId: 'p2',
            callId: 'c2',
            argsDigest: '2'.repeat(64),
          },
          'read_file',
          { file_path: notesPath },
        );
        const r2Draft = await executor.execute(
          {
            sessionId: sid,
            promptId: 'p3',
            callId: 'c3',
            argsDigest: '3'.repeat(64),
          },
          'read_file',
          { file_path: draftPath },
        );
        fs.unlinkSync(ignorePath);
        const r3Notes = await executor.execute(
          {
            sessionId: sid,
            promptId: 'p4',
            callId: 'c4',
            argsDigest: '4'.repeat(64),
          },
          'read_file',
          { file_path: notesPath },
        );
        const r3Draft = await executor.execute(
          {
            sessionId: sid,
            promptId: 'p5',
            callId: 'c5',
            argsDigest: '5'.repeat(64),
          },
          'read_file',
          { file_path: draftPath },
        );
        return {
          initialNotes: r1.executionStatus,
          afterModifyNotes: r2Notes.executionStatus,
          afterModifyDraft: r2Draft.executionStatus,
          afterDeleteNotes: r3Notes.executionStatus,
          afterDeleteDraft: r3Draft.executionStatus,
        };
      } finally {
        await executor.close();
        cache?.clear();
      }
    };

    const expected = {
      initialNotes: 'error',
      afterModifyNotes: 'success',
      afterModifyDraft: 'error',
      afterDeleteNotes: 'success',
      afterDeleteDraft: 'success',
    };
    expect(await runArm('uncached')).toEqual(expected);
    expect(await runArm('cached')).toEqual(expected);
  });

  it('invokes onEvict on LRU overflow, replacement, evict, and clear so shadowed key maps stay bounded', () => {
    const wsA = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-evict-hook-a-')),
    );
    const wsB = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-evict-hook-b-')),
    );
    tempDirs.push(wsA, wsB);

    const evicted: string[] = [];
    const trackedBySession = new Map<string, Set<string>>();
    const pruneTracked = createAssetKeyPruner(trackedBySession);
    const cache = new ManagedToolSetCache({
      maxEntries: 2,
      onEvict: (key) => {
        evicted.push(key);
        pruneTracked(key);
      },
    });
    try {
      cache.getOrCreate({
        sessionId: 'asset-1',
        directory: wsA,
        workspaceRoot: wsA,
        resident: false,
      });
      trackedBySession.set('rs-1', new Set(['asset-1']));

      cache.getOrCreate({
        sessionId: 'asset-2',
        directory: wsA,
        workspaceRoot: wsA,
        resident: false,
      });
      trackedBySession.get('rs-1')!.add('asset-2');
      trackedBySession.set('rs-2', new Set(['asset-2']));

      // Overflow maxEntries=2: LRU evicts asset-1 and prunes it from rs-1.
      cache.getOrCreate({
        sessionId: 'asset-3',
        directory: wsA,
        workspaceRoot: wsA,
        resident: false,
      });
      expect(evicted).toEqual(['asset-1']);
      expect([...(trackedBySession.get('rs-1') ?? [])]).toEqual(['asset-2']);

      // Directory change replaces asset-2 and fires onEvict once, pruning empty rs-1 and rs-2.
      cache.getOrCreate({
        sessionId: 'asset-2',
        directory: wsB,
        workspaceRoot: wsB,
        resident: false,
      });
      expect(evicted).toEqual(['asset-1', 'asset-2']);
      expect(trackedBySession.size).toBe(0);

      // Explicit evict and clear invoke onEvict for remaining entries only.
      expect(cache.evict('asset-3')).toBe(true);
      expect(cache.evict('asset-3')).toBe(false);
      expect(evicted).toEqual(['asset-1', 'asset-2', 'asset-3']);

      cache.clear();
      expect(evicted).toEqual(['asset-1', 'asset-2', 'asset-3', 'asset-2']);
    } finally {
      cache.clear();
    }
  });
});
