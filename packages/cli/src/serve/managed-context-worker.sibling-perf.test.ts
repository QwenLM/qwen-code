/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import {
  getSessionModel,
  getSessionProjectDir,
} from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import {
  MANAGED_CONTEXT_PROTOCOL,
  type ManagedContextBoot,
} from './managed-context-envelope.js';
import {
  ManagedContextMount,
  prepareManagedContextDependencies,
  registerManagedContextRoutes,
} from './managed-context-worker.js';
import { computeManagedContextDigest } from './managed-workspace-binding.js';
import {
  WORKSPACE_ACTIVATION_ROUTE,
  WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CONTEXT_CONFIG_REF,
  WORKSPACE_EXECUTION_PROFILE,
} from './managed-workspace-activation.js';
import {
  MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
  MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST,
} from './managed-extension-profile.js';
import type { ManagedToolExecutor } from './managed-runtime-tool-executor.js';

const globWorkerAssets = vi.hoisted(() => ({ directory: '' }));
vi.mock(
  '@qwen-code/qwen-code-core/utils/bundlePaths.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/bundlePaths.js')
    >()),
    resolveBundleDir: () => globWorkerAssets.directory,
  }),
);

beforeAll(async () => {
  globWorkerAssets.directory = fs.mkdtempSync(
    path.join(os.tmpdir(), 'managed-sibling-glob-'),
  );
  const { build } = await import('esbuild');
  await build({
    entryPoints: [
      path.resolve(
        import.meta.dirname,
        '../../../core/src/tools/glob-search-worker.ts',
      ),
    ],
    outfile: path.join(globWorkerAssets.directory, 'glob-search-worker.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
  });
}, 30_000);

afterAll(() => {
  if (globWorkerAssets.directory) {
    fs.rmSync(globWorkerAssets.directory, { recursive: true, force: true });
  }
});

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

const BASE_BOOT = fixtures.boot;
const HEADERS = Object.freeze({
  authorization: `Bearer ${BASE_BOOT.token}`,
  'cache-control': 'no-store',
  'content-type': 'application/json',
  'x-qwen-managed-lease-id': BASE_BOOT.leaseId,
  'x-qwen-managed-lease-epoch': String(BASE_BOOT.epoch),
});
const CONTEXT = '/internal/managed-runtime/v3/context';
const EXECUTE = '/internal/managed-runtime/v2/execute';
const ACTIVATION = WORKSPACE_ACTIVATION_ROUTE.path;

interface RunningWorker {
  readonly origin: string;
  readonly boot: ManagedContextBoot;
  readonly executor: ManagedToolExecutor;
  close(): Promise<void>;
}

const openWorkers = new Set<RunningWorker>();

afterEach(async () => {
  await Promise.all([...openWorkers].map((worker) => worker.close()));
  openWorkers.clear();
});

function makeWorkspace(directories: readonly string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-sibling-perf-'));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of directories) {
    fs.mkdirSync(path.join(root, ...dir.split('/')), { recursive: true });
  }
  return root;
}

function makeBoot(
  mountRoot: string,
  runtimeInstanceId = BASE_BOOT.runtimeInstanceId,
): ManagedContextBoot {
  return {
    ...BASE_BOOT,
    runtimeInstanceId,
    mountRoot: fs.realpathSync.native(mountRoot),
    isolationClass: 'workspace',
    capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
  };
}

async function startCustomWorker(
  mountRoot: string,
  mount?: ManagedContextMount,
  runtimeInstanceId?: string,
  bootOverrides?: Partial<ManagedContextBoot>,
): Promise<RunningWorker> {
  const boot: ManagedContextBoot = {
    ...makeBoot(mountRoot, runtimeInstanceId),
    ...bootOverrides,
  };
  const app = express();
  const preloaded = await prepareManagedContextDependencies(boot);
  const executor = registerManagedContextRoutes(
    app,
    boot,
    undefined,
    undefined,
    mount ?? new ManagedContextMount(boot.mountRoot),
    undefined,
    undefined,
    undefined,
    false,
    preloaded,
  );
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Unexpected server address');
  }
  const running: RunningWorker = {
    origin: `http://127.0.0.1:${address.port}`,
    boot,
    executor,
    close: async () => {
      await executor.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  openWorkers.add(running);
  return running;
}

function post(origin: string, route: string, body: unknown): Promise<Response> {
  return fetch(`${origin}${route}`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify(body),
  });
}

function installBody(
  boot: ManagedContextBoot,
  sessionId: string,
  cwdRelative: string,
) {
  const binding = {
    tenantId: boot.tenantId,
    workspaceId: boot.workspaceId,
    workspaceGeneration: boot.workspaceGeneration,
    storageId: boot.storageId,
    cwdRelative,
    contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
    contextRevision: '1',
  };
  return {
    protocolVersion: 3,
    managedContext: MANAGED_CONTEXT_PROTOCOL,
    operationId: `op-${sessionId}`,
    sessionId,
    binding,
    contextDigest: computeManagedContextDigest(binding),
  };
}

function activationBody(
  install: ReturnType<typeof installBody>,
  operation: 'activate' | 'release' = 'activate',
) {
  return {
    protocolVersion: 1,
    operation,
    sessionId: install.sessionId,
    contextDigest: install.contextDigest,
    contextConfigRef: install.binding.contextConfigRef,
    profile: WORKSPACE_EXECUTION_PROFILE,
  };
}

function executeBody(
  sessionId: string,
  callId: string,
  toolName: string,
  input: Record<string, unknown>,
) {
  return {
    protocolVersion: 2,
    reference: {
      sessionId,
      promptId: 'prompt-1',
      callId,
      argsDigest: managedToolDigest(input),
    },
    toolName,
    input,
  };
}

describe('ManagedContextWorker sibling ownership optimization & safety', () => {
  it('avoids O(N) mount verification on read_file and O(F*N) checks on glob while preserving sibling isolation', async () => {
    const siblingDirs = Array.from(
      { length: 20 },
      (_, i) => `services/s-${String(i).padStart(2, '0')}`,
    );
    const root = makeWorkspace([
      'services/api/src',
      'services/api/nested-sibling',
      'services/shared',
      ...siblingDirs,
    ]);
    fs.writeFileSync(path.join(root, 'services/api/own.txt'), 'own-content');
    for (let i = 0; i < 30; i += 1) {
      fs.writeFileSync(
        path.join(root, 'services/api/src', `file-${i}.ts`),
        `export const n = ${i};\n`,
      );
    }
    fs.writeFileSync(
      path.join(root, 'services/s-15/secret.txt'),
      'sibling-secret',
    );
    fs.writeFileSync(
      path.join(root, 'services/api/nested-sibling/private.ts'),
      'nested-secret',
    );

    let verifyCalls = 0;
    const mount = new ManagedContextMount(
      fs.realpathSync.native(root),
      async () => {
        verifyCalls += 1;
      },
    );
    const worker = await startCustomWorker(root, mount);

    const caller = installBody(worker.boot, 'caller', 'services/api');
    expect((await post(worker.origin, CONTEXT, caller)).status).toBe(200);
    expect(
      (await post(worker.origin, ACTIVATION, activationBody(caller))).status,
    ).toBe(200);

    // Install 60 sibling sessions: 20 at '.', 20 sharing 'services/shared', 20 distinct.
    for (let i = 0; i < 20; i += 1) {
      expect(
        (
          await post(
            worker.origin,
            CONTEXT,
            installBody(worker.boot, `root-sib-${i}`, '.'),
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await post(
            worker.origin,
            CONTEXT,
            installBody(worker.boot, `shared-sib-${i}`, 'services/shared'),
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await post(
            worker.origin,
            CONTEXT,
            installBody(worker.boot, `distinct-sib-${i}`, siblingDirs[i]),
          )
        ).status,
      ).toBe(200);
    }

    // 1. read_file on caller's own file: verifyStorage must stay O(1) (3 calls),
    // not O(N) (60+ calls).
    verifyCalls = 0;
    const ownRead = await (
      await post(
        worker.origin,
        EXECUTE,
        executeBody('caller', 'read-own', 'read_file', {
          file_path: 'own.txt',
        }),
      )
    ).json();
    expect(ownRead.result.executionStatus).toBe('success');
    expect(JSON.stringify(ownRead.result.responseParts)).toContain(
      'own-content',
    );
    expect(verifyCalls).toBeLessThanOrEqual(4);

    // 2. read_file targeting a sibling directory is still refused.
    const sibRead = await (
      await post(
        worker.origin,
        EXECUTE,
        executeBody('caller', 'read-sib', 'read_file', {
          file_path: '../s-15/secret.txt',
        }),
      )
    ).json();
    expect(sibRead.result.executionStatus).toBe('error');
    expect(JSON.stringify(sibRead)).not.toContain('sibling-secret');

    // 3. glob returning 30 files across 60 siblings checks sibling ownership in
    // one batch rather than 30 * 60 separate lookups.
    verifyCalls = 0;
    const ownGlob = await (
      await post(
        worker.origin,
        EXECUTE,
        executeBody('caller', 'glob-own', 'glob', {
          pattern: 'src/*.ts',
        }),
      )
    ).json();
    expect(ownGlob.result.executionStatus).toBe('success');
    expect(JSON.stringify(ownGlob.result.responseParts)).toContain(
      'file-29.ts',
    );
    expect(verifyCalls).toBeLessThanOrEqual(5);

    // 4. Installing a strict child sibling inside caller's directory makes a
    // glob that touches it fail closed in batch mode too.
    expect(
      (
        await post(
          worker.origin,
          CONTEXT,
          installBody(worker.boot, 'nested-sib', 'services/api/nested-sibling'),
        )
      ).status,
    ).toBe(200);
    const blockedGlob = await (
      await post(
        worker.origin,
        EXECUTE,
        executeBody('caller', 'glob-blocked', 'glob', {
          pattern: 'nested-sibling/*.ts',
        }),
      )
    ).json();
    expect(blockedGlob.result.executionStatus).toBe('error');
    expect(blockedGlob.result.error?.message).toBe(
      'Glob results must stay within the Session working directory.',
    );
    expect(JSON.stringify(blockedGlob)).not.toContain('private.ts');
  });

  it('refuses mixed-hit glob batches regardless of which hit appears first in collectedFilePaths', async () => {
    // Symmetric pair guarantees that under any filesystem readdir order, one
    // of the two '**/*.ts' batches places the caller's own file at targets[0]
    // and the sibling file at targets[1].
    const root = makeWorkspace([
      'case-a/alpha',
      'case-a/beta',
      'case-b/alpha',
      'case-b/beta',
    ]);
    fs.writeFileSync(path.join(root, 'case-a/alpha/file.ts'), 'sib-a');
    fs.writeFileSync(path.join(root, 'case-a/beta/file.ts'), 'own-a');
    fs.writeFileSync(path.join(root, 'case-b/alpha/file.ts'), 'own-b');
    fs.writeFileSync(path.join(root, 'case-b/beta/file.ts'), 'sib-b');

    const worker = await startCustomWorker(root);
    for (const [callerId, callerCwd, sibId, sibCwd] of [
      ['caller-a', 'case-a', 'sib-a', 'case-a/alpha'],
      ['caller-b', 'case-b', 'sib-b', 'case-b/beta'],
    ] as const) {
      const caller = installBody(worker.boot, callerId, callerCwd);
      expect((await post(worker.origin, CONTEXT, caller)).status).toBe(200);
      expect(
        (await post(worker.origin, ACTIVATION, activationBody(caller))).status,
      ).toBe(200);
      expect(
        (
          await post(
            worker.origin,
            CONTEXT,
            installBody(worker.boot, sibId, sibCwd),
          )
        ).status,
      ).toBe(200);

      const res = await (
        await post(
          worker.origin,
          EXECUTE,
          executeBody(callerId, `mixed-${callerId}`, 'glob', {
            pattern: '**/*.ts',
          }),
        )
      ).json();
      expect(res.result.executionStatus).toBe('error');
      expect(res.result.error?.message).toBe(
        'Glob results must stay within the Session working directory.',
      );
      expect(JSON.stringify(res)).not.toContain('file.ts');
    }
  });

  it('fails closed when mount verification breaks between initial root check and tail check on the fast path', async () => {
    const root = makeWorkspace(['services/api', 'services/web']);
    fs.writeFileSync(path.join(root, 'services/api/note.txt'), 'secret-note');

    let failOnCall = -1;
    let verifyCalls = 0;
    const mount = new ManagedContextMount(
      fs.realpathSync.native(root),
      async () => {
        verifyCalls += 1;
        if (failOnCall > 0 && verifyCalls >= failOnCall) {
          throw new Error('storage fenced');
        }
      },
    );
    const worker = await startCustomWorker(root, mount);

    const caller = installBody(worker.boot, 'caller', 'services/api');
    expect((await post(worker.origin, CONTEXT, caller)).status).toBe(200);
    expect(
      (await post(worker.origin, ACTIVATION, activationBody(caller))).status,
    ).toBe(200);
    expect(
      (
        await post(
          worker.origin,
          CONTEXT,
          installBody(worker.boot, 'sibling', 'services/web'),
        )
      ).status,
    ).toBe(200);

    // Reset counter: call 1 = caller mount.resolve, call 2 = entry rootDirectory,
    // call 3 = tail rootDirectory after concurrent sibling lookup.
    verifyCalls = 0;
    failOnCall = 3;
    const fencedRead = await (
      await post(
        worker.origin,
        EXECUTE,
        executeBody('caller', 'read-fenced', 'read_file', {
          file_path: 'note.txt',
        }),
      )
    ).json();
    expect(fencedRead.result.executionStatus).toBe('error');
    expect(JSON.stringify(fencedRead)).not.toContain('secret-note');
  });

  it('preserves symlink-redirected sibling refusal on the fast path', async () => {
    const root = makeWorkspace([
      'services/api/node_modules/@acme',
      'services/web',
      'packages/ui',
    ]);
    fs.writeFileSync(path.join(root, 'packages/ui/index.ts'), 'shared-ui');
    fs.symlinkSync(
      path.join(root, 'packages/ui'),
      path.join(root, 'services/api/node_modules/@acme/ui'),
      'junction',
    );

    const worker = await startCustomWorker(root);
    const caller = installBody(worker.boot, 'caller', 'services/api');
    expect((await post(worker.origin, CONTEXT, caller)).status).toBe(200);
    expect(
      (await post(worker.origin, ACTIVATION, activationBody(caller))).status,
    ).toBe(200);
    expect(
      (
        await post(
          worker.origin,
          CONTEXT,
          installBody(worker.boot, 'sibling', 'services/web'),
        )
      ).status,
    ).toBe(200);

    // Replace the sibling directory with a symlink pointing at the shared dir.
    fs.rmSync(path.join(root, 'services/web'), {
      recursive: true,
      force: true,
    });
    fs.symlinkSync(
      path.join(root, 'packages/ui'),
      path.join(root, 'services/web'),
      'junction',
    );

    const redirected = await (
      await post(
        worker.origin,
        EXECUTE,
        executeBody('caller', 'read-redirected', 'read_file', {
          file_path: 'node_modules/@acme/ui/index.ts',
        }),
      )
    ).json();
    expect(redirected.result.executionStatus).toBe('error');
    expect(JSON.stringify(redirected)).not.toContain('shared-ui');
  });

  it('keeps custom/spied mount.resolve fallback while deduplicating cwdRelative and skipping "."', async () => {
    const root = makeWorkspace([
      'services/api',
      'services/dup',
      'services/a',
      'services/b',
    ]);
    fs.writeFileSync(path.join(root, 'services/api/ok.txt'), 'ok-data');
    const mount = new ManagedContextMount(fs.realpathSync.native(root));
    const resolveSpy = vi.spyOn(mount, 'resolve');
    const worker = await startCustomWorker(root, mount);

    const caller = installBody(worker.boot, 'caller', 'services/api');
    expect((await post(worker.origin, CONTEXT, caller)).status).toBe(200);
    expect(
      (await post(worker.origin, ACTIVATION, activationBody(caller))).status,
    ).toBe(200);
    for (let i = 0; i < 10; i += 1) {
      expect(
        (
          await post(
            worker.origin,
            CONTEXT,
            installBody(worker.boot, `root-${i}`, '.'),
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await post(
            worker.origin,
            CONTEXT,
            installBody(worker.boot, `dup-${i}`, 'services/dup'),
          )
        ).status,
      ).toBe(200);
    }
    expect(
      (
        await post(
          worker.origin,
          CONTEXT,
          installBody(worker.boot, 'sib-a', 'services/a'),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await post(
          worker.origin,
          CONTEXT,
          installBody(worker.boot, 'sib-b', 'services/b'),
        )
      ).status,
    ).toBe(200);

    resolveSpy.mockClear();
    const res = await (
      await post(
        worker.origin,
        EXECUTE,
        executeBody('caller', 'read-ok', 'read_file', { file_path: 'ok.txt' }),
      )
    ).json();
    expect(res.result.executionStatus).toBe('success');

    // Calls: 1 for caller's own 'services/api' + 3 unique non-'.' siblings
    // ('services/dup', 'services/a', 'services/b'); never '.' and never 10x dup.
    const resolvedCwds = resolveSpy.mock.calls.map(([cwd]) => cwd);
    expect(resolvedCwds).not.toContain('.');
    expect(resolvedCwds.filter((cwd) => cwd === 'services/dup')).toHaveLength(
      1,
    );
    expect(resolvedCwds).toHaveLength(4);
  });

  it('cleans up sessionProjectDir and sessionModel registrations on workspace deactivation', async () => {
    const root = makeWorkspace(['services/api']);
    fs.writeFileSync(path.join(root, 'services/api/hello.txt'), 'hello');
    const runtimeId = 'runtime-deact-cleanup';
    const worker = await startCustomWorker(root, undefined, runtimeId);

    const install = installBody(worker.boot, 'session-deact', 'services/api');
    expect((await post(worker.origin, CONTEXT, install)).status).toBe(200);
    expect(
      (await post(worker.origin, ACTIVATION, activationBody(install))).status,
    ).toBe(200);

    const readRes = await (
      await post(
        worker.origin,
        EXECUTE,
        executeBody('session-deact', 'call-1', 'read_file', {
          file_path: 'hello.txt',
        }),
      )
    ).json();
    expect(readRes.result.executionStatus).toBe('success');

    const registryKey = `${runtimeId}.${createHash('sha256')
      .update('session-deact')
      .digest('hex')
      .slice(0, 32)}`;
    expect(getSessionProjectDir(registryKey)).toBeDefined();
    expect(getSessionModel(registryKey)).toBe('managed-runtime-worker');

    expect(
      (
        await post(
          worker.origin,
          ACTIVATION,
          activationBody(install, 'release'),
        )
      ).status,
    ).toBe(200);

    expect(getSessionProjectDir(registryKey)).toBeUndefined();
    expect(getSessionModel(registryKey)).toBeUndefined();
  });

  it('cleans up sessionProjectDir and sessionModel when release races with an in-flight resolveTools start', async () => {
    const root = makeWorkspace(['services/api']);
    fs.writeFileSync(path.join(root, 'services/api/hello.txt'), 'hello');
    const runtimeId = 'runtime-deact-race-cleanup';
    const mount = new ManagedContextMount(fs.realpathSync.native(root));

    let enteredResolve!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    let releaseResolve!: () => void;
    const gatePromise = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    onTestFinished(() => releaseResolve());

    const originalResolve = mount.resolve.bind(mount);
    let armed = false;
    let gated = false;
    vi.spyOn(mount, 'resolve').mockImplementation(async (cwdRelative) => {
      if (armed && !gated && cwdRelative === 'services/api') {
        gated = true;
        enteredResolve();
        await gatePromise;
      }
      return originalResolve(cwdRelative);
    });

    const worker = await startCustomWorker(root, mount, runtimeId);
    const install = installBody(worker.boot, 'session-race', 'services/api');
    expect((await post(worker.origin, CONTEXT, install)).status).toBe(200);
    expect(
      (await post(worker.origin, ACTIVATION, activationBody(install))).status,
    ).toBe(200);

    // Arm the gate only for execute so it pauses inside mount.resolve while tracked in pendingStarts.
    armed = true;
    const inflightExecute = post(
      worker.origin,
      EXECUTE,
      executeBody('session-race', 'call-race', 'read_file', {
        file_path: 'hello.txt',
      }),
    );
    await enteredPromise;

    // Deactivate the session while execute is still pending start.
    expect(
      (
        await post(
          worker.origin,
          ACTIVATION,
          activationBody(install, 'release'),
        )
      ).status,
    ).toBe(200);

    // Unblock mount.resolve so execute creates the toolset, observes isActive() === false, and fails.
    releaseResolve();
    const res = await inflightExecute;
    expect(res.status).toBe(409);

    // Allow trackStart cleanup microtask to settle.
    await new Promise((resolve) => setTimeout(resolve, 10));

    const registryKey = `${runtimeId}.${createHash('sha256')
      .update('session-race')
      .digest('hex')
      .slice(0, 32)}`;
    expect(getSessionProjectDir(registryKey)).toBeUndefined();
    expect(getSessionModel(registryKey)).toBeUndefined();
  });

  it('fails closed on a single-session workspace when mount root verification breaks after caller resolve', async () => {
    const root = makeWorkspace(['services/api']);
    fs.writeFileSync(path.join(root, 'services/api/solo.txt'), 'solo-secret');

    let failFromCall = -1;
    let verifyCalls = 0;
    const mount = new ManagedContextMount(
      fs.realpathSync.native(root),
      async () => {
        verifyCalls += 1;
        if (failFromCall > 0 && verifyCalls >= failFromCall) {
          throw new Error('storage fenced');
        }
      },
    );
    const worker = await startCustomWorker(root, mount);

    // Only one session is installed and activated (zero sibling sessions).
    const solo = installBody(worker.boot, 'solo-session', 'services/api');
    expect((await post(worker.origin, CONTEXT, solo)).status).toBe(200);
    expect(
      (await post(worker.origin, ACTIVATION, activationBody(solo))).status,
    ).toBe(200);

    // Control arm: without a storage fault, reading the file succeeds.
    verifyCalls = 0;
    failFromCall = -1;
    const healthy = await (
      await post(
        worker.origin,
        EXECUTE,
        executeBody('solo-session', 'solo-ok', 'read_file', {
          file_path: 'solo.txt',
        }),
      )
    ).json();
    expect(healthy.result.executionStatus).toBe('success');
    expect(JSON.stringify(healthy.result.responseParts)).toContain(
      'solo-secret',
    );

    // Fault arm A: call #1 (caller mount.resolve) passes, call #2+ (initial
    // isSiblingOwned mount.rootDirectory) throws — must fail closed.
    verifyCalls = 0;
    failFromCall = 2;
    const fencedAtEntry = await (
      await post(
        worker.origin,
        EXECUTE,
        executeBody('solo-session', 'solo-fenced-2', 'read_file', {
          file_path: 'solo.txt',
        }),
      )
    ).json();
    expect(fencedAtEntry.result.executionStatus).toBe('error');
    expect(JSON.stringify(fencedAtEntry)).not.toContain('solo-secret');

    // Fault arm B: calls #1 and #2 pass, call #3+ (trailing mount.rootDirectory
    // recheck) throws — must also fail closed when there are zero siblings.
    verifyCalls = 0;
    failFromCall = 3;
    const fencedAtTail = await (
      await post(
        worker.origin,
        EXECUTE,
        executeBody('solo-session', 'solo-fenced-3', 'read_file', {
          file_path: 'solo.txt',
        }),
      )
    ).json();
    expect(fencedAtTail.result.executionStatus).toBe('error');
    expect(JSON.stringify(fencedAtTail)).not.toContain('solo-secret');
  });

  it.skipIf(!['darwin', 'linux'].includes(process.platform))(
    'does not leak sessionProjectDir or sessionModel when an extension-enabled session fails its first extension call',
    async () => {
      const root = makeWorkspace(['services/api']);
      const cacheDirectory = fs.mkdtempSync(
        path.join(os.tmpdir(), 'qwen-ext-leak-'),
      );
      onTestFinished(() =>
        fs.rmSync(cacheDirectory, { recursive: true, force: true }),
      );
      const runtimeId = 'runtime-ext-first-fail';
      const worker = await startCustomWorker(root, undefined, runtimeId, {
        capabilityDigest:
          process.platform === 'linux'
            ? MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST
            : MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
        managedExtensions: {
          enabled: true,
          mode:
            process.platform === 'linux'
              ? 'linux-cgroup'
              : 'developer-process-group',
          cacheDirectory,
          ...(process.platform === 'linux'
            ? { cgroupRoot: path.join(cacheDirectory, 'cgroup') }
            : {}),
        },
      });

      const install = installBody(
        worker.boot,
        'session-ext-fail',
        'services/api',
      );
      expect((await post(worker.origin, CONTEXT, install)).status).toBe(200);
      expect(
        (await post(worker.origin, ACTIVATION, activationBody(install))).status,
      ).toBe(200);

      // First call on this active session carries a conflicting managedExtension
      // context, hitting extensionToolSet's Session binding conflict check.
      const failed = await post(
        worker.origin,
        EXECUTE,
        executeBody('session-ext-fail', 'ext-fail-1', 'read_file', {
          file_path: 'any.txt',
          managedExtension: {
            harnessSessionId: 'unbound-logical-session',
            configRevision: 1,
            pin: {
              extensionId: 'ext-a',
              revision: '1',
              digest: 'sha256:' + 'a'.repeat(64),
            },
          },
        }),
      );
      expect(failed.status).toBe(500);
      const failedBody = await failed.text();
      expect(failedBody).toContain('Extension tool Session binding conflicts');

      expect(
        (
          await post(
            worker.origin,
            ACTIVATION,
            activationBody(install, 'release'),
          )
        ).status,
      ).toBe(200);
      await worker.close();
      openWorkers.delete(worker);

      const registryKey = `${runtimeId}.${createHash('sha256')
        .update('session-ext-fail')
        .digest('hex')
        .slice(0, 32)}`;
      expect(getSessionProjectDir(registryKey)).toBeUndefined();
      expect(getSessionModel(registryKey)).toBeUndefined();
    },
  );
});
