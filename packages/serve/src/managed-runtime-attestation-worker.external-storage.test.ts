/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import type { ManagedContextBoot } from './managed-context-envelope.js';
import {
  EXTERNAL_PUBLICATION_ROUTES,
  startManagedRuntimeAttestationWorker,
  type ManagedRuntimeAttestationWorkerHandle,
  type ManagedRuntimeExternalStorageOption,
} from './managed-runtime-attestation-worker.js';
import {
  PERSONAL_WORKER_BASE_RUNTIME_PATHS,
  PERSONAL_WORKER_SHELL_RUNTIME_PATHS,
  SHELL_RESTRICTED_WORKER_ROUTES,
  resolveManagedRuntimeWorkerRoutePlan,
} from './managed-runtime-worker-routes.js';
import {
  EXTERNAL_SHELL_CAPABILITY_DIGEST,
  WORKSPACE_ACTIVATION_ROUTE,
  WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CONTEXT_CONFIG_REF,
  WORKSPACE_EXECUTION_PROFILE,
} from './managed-workspace-activation.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import { MANAGED_RUNTIME_TERMINAL_ROUTE } from './managed-runtime-terminal.js';
import { computeManagedContextDigest } from './managed-workspace-binding.js';

const handles: ManagedRuntimeAttestationWorkerHandle[] = [];
const tempDirs: string[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const ws of sockets.splice(0)) {
    try {
      ws.terminate();
    } catch {
      // Ignore cleanup errors.
    }
  }
  for (const handle of handles.splice(0)) {
    await handle.close().catch(() => {});
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function createWorkspaceDir(): Promise<string> {
  const dir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-ext-worker-ws-')),
  );
  tempDirs.push(dir);
  return dir;
}

function makeBoot(
  mountRoot: string,
  overrides: Partial<ManagedContextBoot> = {},
): ManagedContextBoot {
  return {
    type: 'boot',
    version: 2,
    managedContext: 'managed-context/1',
    runtimeInstanceId: `rt-${randomUUID().slice(0, 8)}`,
    runtimeIncarnation: `inc-${randomUUID().slice(0, 8)}`,
    leaseId: `lease-${randomUUID().slice(0, 8)}`,
    provisionRequestId: `prov-${randomUUID().slice(0, 8)}`,
    epoch: 1,
    token: 't'.repeat(43),
    tenantId: 'tenant-1',
    workspaceId: 'ws-personal-1',
    workspaceGeneration: '1',
    storageId: 'ws-personal-1',
    mountRoot,
    capabilityDigest: EXTERNAL_SHELL_CAPABILITY_DIGEST,
    isolationClass: 'session',
    ...overrides,
  };
}

function makeExternalStorage(
  overrides: Partial<ManagedRuntimeExternalStorageOption> = {},
): ManagedRuntimeExternalStorageOption {
  return {
    kind: 'external',
    physicalKey: 'pk-personal-1',
    aliasPath: '/personal/ws-personal-1',
    mountRoot: '/personal/ws-personal-1',
    registrationRevision: 1,
    ...overrides,
  };
}

function authHeaders(boot: ManagedContextBoot): Record<string, string> {
  return {
    authorization: `Bearer ${boot.token}`,
    'cache-control': 'no-store',
    'content-type': 'application/json',
    'x-qwen-managed-lease-id': boot.leaseId,
    'x-qwen-managed-lease-epoch': String(boot.epoch),
  };
}

function postJson(
  url: string,
  headers: Record<string, string>,
  payload: unknown,
): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
}

async function installAndActivate(
  baseUrl: string,
  boot: ManagedContextBoot,
  headers: Record<string, string>,
  sessionId: string,
  cwdRelative = '.',
) {
  const binding = {
    tenantId: boot.tenantId,
    workspaceId: boot.workspaceId,
    workspaceGeneration: boot.workspaceGeneration,
    storageId: boot.storageId,
    cwdRelative,
    contextRevision: '1',
    contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
  };
  const contextDigest = computeManagedContextDigest(binding);
  const installed = await postJson(
    `${baseUrl}/internal/managed-runtime/v3/context`,
    { ...headers, 'X-Qwen-Managed-Worker-Environment': '1' },
    {
      protocolVersion: 3,
      managedContext: 'managed-context/1',
      operationId: `op-${sessionId}`,
      sessionId,
      binding,
      contextDigest,
    },
  );
  expect(installed.status).toBe(200);
  const { workerEnvironment } = await installed.json();
  expect(workerEnvironment).toMatchObject({
    platform: process.platform,
    arch: process.arch,
    executionEnvironment: 'external',
  });
  expect(
    (
      await postJson(`${baseUrl}${WORKSPACE_ACTIVATION_ROUTE.path}`, headers, {
        protocolVersion: 1,
        sessionId,
        contextDigest,
        contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
        profile: WORKSPACE_EXECUTION_PROFILE,
        operation: 'activate',
      })
    ).status,
  ).toBe(200);
  return workerEnvironment;
}

async function openTerminalWs(
  baseUrl: string,
  boot: ManagedContextBoot,
  terminalId: string,
  sessionId: string,
): Promise<WebSocket> {
  const wsUrl = new URL(MANAGED_RUNTIME_TERMINAL_ROUTE.path, baseUrl);
  wsUrl.protocol = 'ws:';
  wsUrl.searchParams.set('terminalId', terminalId);
  wsUrl.searchParams.set('cwd', sessionId);
  wsUrl.searchParams.set('replay', '1');
  const ws = new WebSocket(wsUrl.toString(), {
    headers: {
      Authorization: `Bearer ${boot.token}`,
      'Cache-Control': 'no-store',
      'X-Qwen-Managed-Lease-Id': boot.leaseId,
      'X-Qwen-Managed-Lease-Epoch': String(boot.epoch),
    },
  });
  sockets.push(ws);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('terminal ws open timeout'));
    }, 10_000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once('unexpected-response', (_req, res) => {
      clearTimeout(timer);
      reject(
        Object.assign(new Error(`upgrade refused ${res.statusCode}`), {
          status: res.statusCode,
        }),
      );
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  return ws;
}

async function expectTerminalOutput(
  ws: WebSocket,
  command: string,
  expected: string,
): Promise<void> {
  let output = '';
  const onMessage = (data: WebSocket.RawData) => {
    output += data.toString();
  };
  ws.on('message', onMessage);
  try {
    ws.send(`${command}\r`);
    await vi.waitFor(() => expect(output).toContain(expected), {
      timeout: 10_000,
    });
  } finally {
    ws.off('message', onMessage);
  }
}

describe('Personal worker route allowlists and disableShell route plan', () => {
  it('explicitly includes EXTERNAL_PUBLICATION_ROUTES in PERSONAL_WORKER_BASE_RUNTIME_PATHS without shell routes', () => {
    for (const route of EXTERNAL_PUBLICATION_ROUTES) {
      expect(PERSONAL_WORKER_BASE_RUNTIME_PATHS.has(route.path)).toBe(true);
      expect(PERSONAL_WORKER_SHELL_RUNTIME_PATHS.has(route.path)).toBe(false);
    }
    for (const shellPath of PERSONAL_WORKER_SHELL_RUNTIME_PATHS) {
      expect(PERSONAL_WORKER_BASE_RUNTIME_PATHS.has(shellPath)).toBe(false);
    }
  });

  it('omits shell-restricted routes when disableShell is true without altering default plans', () => {
    const enabled = resolveManagedRuntimeWorkerRoutePlan({
      bootVersion: 2,
      capabilityDigest: EXTERNAL_SHELL_CAPABILITY_DIGEST,
      managedExtensions: false,
      csi: false,
      capturePublisher: false,
      remotePublishers: false,
      publication: true,
    });
    const disabled = resolveManagedRuntimeWorkerRoutePlan({
      bootVersion: 2,
      capabilityDigest: EXTERNAL_SHELL_CAPABILITY_DIGEST,
      managedExtensions: false,
      csi: false,
      capturePublisher: false,
      remotePublishers: false,
      publication: true,
      disableShell: true,
    });

    for (const route of EXTERNAL_PUBLICATION_ROUTES) {
      expect(enabled.routes).toContain(route);
      expect(disabled.routes).toContain(route);
    }
    for (const restricted of SHELL_RESTRICTED_WORKER_ROUTES) {
      expect(disabled.routes).not.toContain(restricted);
    }
  });
});

describe('startManagedRuntimeAttestationWorker externalStorage & interactiveTerminal', () => {
  it('supports concurrent externalStorage workers over tmpdir spool, serves publication routes on main listener, and cleans up spool on close', async () => {
    const wsA = await createWorkspaceDir();
    const wsB = await createWorkspaceDir();
    const bootA = makeBoot(wsA);
    const bootB = makeBoot(wsB);
    const storageA = makeExternalStorage({ physicalKey: 'pk-a' });
    const storageB = makeExternalStorage({ physicalKey: 'pk-b' });

    const beforeSpools = new Set(
      (await fs.readdir(os.tmpdir())).filter((name) =>
        name.startsWith('qwen-managed-external-pub-'),
      ),
    );

    const workerA = await startManagedRuntimeAttestationWorker(
      bootA,
      undefined,
      undefined,
      undefined,
      undefined,
      { externalStorage: storageA },
    );
    handles.push(workerA);
    const workerB = await startManagedRuntimeAttestationWorker(
      bootB,
      undefined,
      undefined,
      undefined,
      undefined,
      { externalStorage: storageB },
    );
    handles.push(workerB);

    expect(workerA.ready.publication).toEqual({
      url: workerA.ready.url,
      paths: EXTERNAL_PUBLICATION_ROUTES.map((route) => route.path),
    });
    expect(workerB.ready.publication?.url).toBe(workerB.ready.url);
    expect(workerA.ready.url).not.toBe(workerB.ready.url);

    const createdSpools = (await fs.readdir(os.tmpdir())).filter(
      (name) =>
        name.startsWith('qwen-managed-external-pub-') &&
        !beforeSpools.has(name),
    );
    expect(createdSpools.length).toBeGreaterThanOrEqual(2);

    const headers = authHeaders(bootA);
    const pubHeaders = {
      ...headers,
      'x-qwen-managed-storage-revision': String(storageA.registrationRevision),
      'x-qwen-managed-runtime-incarnation': bootA.runtimeIncarnation,
    };

    // Wrong revision must be rejected with 409.
    const badRev = await postJson(
      `${workerA.ready.url}/internal/managed-runtime/v2/publication:stop-drained`,
      { ...pubHeaders, 'x-qwen-managed-storage-revision': '99' },
      { protocolVersion: 2, channel: 'all' },
    );
    expect(badRev.status).toBe(409);

    // Install context, activate session, execute write_file, ack, then stop-drained.
    const sessionId = 'sess-ext-1';
    const environment = await installAndActivate(
      workerA.ready.url,
      bootA,
      headers,
      sessionId,
    );
    expect(environment.shell).toMatch(/^(bash|cmd|powershell|pwsh)$/);

    const writeInput = { file_path: 'hello.txt', content: 'from-external' };
    const writeRef = {
      sessionId,
      promptId: 'p1',
      callId: 'c1',
      argsDigest: managedToolDigest(writeInput),
    };
    const execRes = await postJson(
      `${workerA.ready.url}/internal/managed-runtime/v2/execute`,
      headers,
      {
        protocolVersion: 2,
        reference: writeRef,
        toolName: 'write_file',
        input: writeInput,
      },
    );
    expect(execRes.status).toBe(200);
    expect(await fs.readFile(path.join(wsA, 'hello.txt'), 'utf8')).toBe(
      'from-external',
    );

    expect(
      (
        await postJson(
          `${workerA.ready.url}/internal/managed-runtime/v2/acknowledge`,
          headers,
          { protocolVersion: 2, reference: writeRef },
        )
      ).status,
    ).toBe(200);

    const drainedRes = await postJson(
      `${workerA.ready.url}/internal/managed-runtime/v2/publication:stop-drained`,
      pubHeaders,
      { protocolVersion: 2, channel: 'all' },
    );
    expect(drainedRes.status).toBe(200);
    expect(await drainedRes.json()).toMatchObject({
      protocolVersion: 2,
      state: 'drained',
      proof: { kind: 'external-publication' },
    });

    await workerA.close();
    await workerB.close();
    handles.length = 0;

    for (const spool of createdSpools) {
      await expect(fs.stat(path.join(os.tmpdir(), spool))).rejects.toThrow();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'admits interactive terminal WS for EXTERNAL_SHELL and DEVELOPER digests, and refuses non-terminal digest or disableShell',
    async () => {
      vi.stubEnv('SHELL', undefined);
      const ws = await createWorkspaceDir();

      // 1. EXTERNAL_SHELL_CAPABILITY_DIGEST admits interactive terminal WS.
      const extBoot = makeBoot(ws, {
        capabilityDigest: EXTERNAL_SHELL_CAPABILITY_DIGEST,
      });
      const extWorker = await startManagedRuntimeAttestationWorker(
        extBoot,
        undefined,
        undefined,
        undefined,
        undefined,
        { externalStorage: makeExternalStorage() },
      );
      handles.push(extWorker);
      await fs.mkdir(path.join(ws, 'project'));
      await installAndActivate(
        extWorker.ready.url,
        extBoot,
        authHeaders(extBoot),
        `terminal-${createHash('sha256').update('sess-ext-term:term-ext-1').digest('hex')}`,
        'project',
      );
      const extWs = await openTerminalWs(
        extWorker.ready.url,
        extBoot,
        'term-ext-1',
        'sess-ext-term',
      );
      await expectTerminalOutput(
        extWs,
        `printf 'ext-pty-marker=%s;\\n' "$(pwd -P)"`,
        `ext-pty-marker=${ws}/project;`,
      );
      extWs.close();

      // 2. DEVELOPER_CAPABILITY_DIGEST admits interactive terminal WS.
      const devCache = await createWorkspaceDir();
      const devBoot = makeBoot(ws, {
        capabilityDigest: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
        managedExtensions: {
          enabled: true,
          mode: 'developer-process-group',
          cacheDirectory: devCache,
        },
      });
      const devWorker = await startManagedRuntimeAttestationWorker(
        devBoot,
        undefined,
        undefined,
        undefined,
        undefined,
        { externalStorage: makeExternalStorage() },
      );
      handles.push(devWorker);
      await installAndActivate(
        devWorker.ready.url,
        devBoot,
        authHeaders(devBoot),
        `terminal-${createHash('sha256').update('sess-dev-term:term-dev-1').digest('hex')}`,
      );
      const devWs = await openTerminalWs(
        devWorker.ready.url,
        devBoot,
        'term-dev-1',
        'sess-dev-term',
      );
      expect(devWs.readyState).toBe(WebSocket.OPEN);
      devWs.close();

      // 3. Plain WORKSPACE_CAPABILITY_DIGEST does not register terminal WS.
      const plainBoot = makeBoot(ws, {
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      });
      const plainWorker = await startManagedRuntimeAttestationWorker(plainBoot);
      handles.push(plainWorker);
      await expect(
        openTerminalWs(
          plainWorker.ready.url,
          plainBoot,
          'term-plain-1',
          'sess-plain',
        ),
      ).rejects.toThrow();

      // 4. disableShell refuses interactive terminal WS even for EXTERNAL_SHELL_CAPABILITY_DIGEST.
      const noShellBoot = makeBoot(ws, {
        capabilityDigest: EXTERNAL_SHELL_CAPABILITY_DIGEST,
      });
      const noShellWorker = await startManagedRuntimeAttestationWorker(
        noShellBoot,
        undefined,
        undefined,
        undefined,
        undefined,
        { disableShell: true, externalStorage: makeExternalStorage() },
      );
      handles.push(noShellWorker);
      await expect(
        openTerminalWs(
          noShellWorker.ready.url,
          noShellBoot,
          'term-noshell-1',
          'sess-noshell',
        ),
      ).rejects.toThrow();
    },
    30_000,
  );

  it('rejects malformed externalStorage and invalid option combinations', async () => {
    const ws = await createWorkspaceDir();
    const boot = makeBoot(ws);
    const devCache = await createWorkspaceDir();
    const badCalls: Array<() => Promise<unknown>> = [
      () =>
        startManagedRuntimeAttestationWorker(
          boot,
          undefined,
          undefined,
          undefined,
          undefined,
          {
            externalStorage: {
              ...makeExternalStorage(),
              extra: 'bad',
            } as unknown as ManagedRuntimeExternalStorageOption,
          },
        ),
      () =>
        startManagedRuntimeAttestationWorker(
          boot,
          undefined,
          undefined,
          undefined,
          undefined,
          {
            externalStorage: makeExternalStorage({
              mountRoot: '/personal/../etc',
            }),
          },
        ),
      () =>
        startManagedRuntimeAttestationWorker(
          boot,
          undefined,
          undefined,
          undefined,
          undefined,
          { externalStorage: makeExternalStorage({ registrationRevision: 0 }) },
        ),
      () =>
        startManagedRuntimeAttestationWorker(
          makeBoot(ws, {
            capabilityDigest: EXTERNAL_SHELL_CAPABILITY_DIGEST,
            isolationClass: 'workspace',
          }),
          undefined,
          undefined,
          undefined,
          undefined,
          { externalStorage: makeExternalStorage() },
        ),
      () =>
        startManagedRuntimeAttestationWorker(
          boot,
          undefined,
          undefined,
          0,
          undefined,
          { externalStorage: makeExternalStorage() },
        ),
      () =>
        startManagedRuntimeAttestationWorker(
          makeBoot(ws, {
            capabilityDigest: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
            managedExtensions: {
              enabled: true,
              mode: 'developer-process-group',
              cacheDirectory: devCache,
            },
          }),
          undefined,
          undefined,
          undefined,
          undefined,
          { disableShell: true },
        ),
    ];
    for (const invoke of badCalls) {
      await expect(invoke()).rejects.toThrow(/invalid/i);
    }
  });

  it('blocks run_shell_command and managed_automation_gate when disableShell is true while keeping read_file working', async () => {
    const ws = await createWorkspaceDir();
    await fs.writeFile(path.join(ws, 'readme.txt'), 'safe-content', 'utf8');
    const boot = makeBoot(ws, {
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    const worker = await startManagedRuntimeAttestationWorker(
      boot,
      undefined,
      undefined,
      undefined,
      undefined,
      { disableShell: true, externalStorage: makeExternalStorage() },
    );
    handles.push(worker);
    const headers = authHeaders(boot);
    const sessionId = 'sess-noshell';
    const environment = await installAndActivate(
      worker.ready.url,
      boot,
      headers,
      sessionId,
    );
    expect(environment).not.toHaveProperty('shell');

    const exec = (
      callId: string,
      toolName: string,
      input: Record<string, string>,
    ) =>
      postJson(
        `${worker.ready.url}/internal/managed-runtime/v2/execute`,
        headers,
        {
          protocolVersion: 2,
          reference: {
            sessionId,
            promptId: 'p1',
            callId,
            argsDigest: managedToolDigest(input),
          },
          toolName,
          input,
        },
      );

    const readRes = await exec('c-read', 'read_file', {
      file_path: 'readme.txt',
    });
    expect(readRes.status).toBe(200);
    expect(JSON.stringify(await readRes.json())).toContain('safe-content');

    expect(
      (
        await exec('c-shell', 'run_shell_command', {
          command: 'echo should-not-run',
        })
      ).status,
    ).not.toBe(200);

    const gateMarker = path.join(ws, 'gate-bypass.txt');
    expect(
      (
        await exec('c-gate', 'managed_automation_gate', {
          gate: `printf bypass > ${JSON.stringify(gateMarker)}`,
        })
      ).status,
    ).not.toBe(200);
    await expect(fs.stat(gateMarker)).rejects.toThrow();
  });

  it('refuses stop-drained with 409 managed_runtime_busy while a PTY terminal is active without interrupting it, and succeeds after the terminal closes', async () => {
    vi.stubEnv('SHELL', undefined);
    const ws = await createWorkspaceDir();
    const storage = makeExternalStorage({ physicalKey: 'pk-pty-busy' });
    const boot = makeBoot(ws, {
      capabilityDigest: EXTERNAL_SHELL_CAPABILITY_DIGEST,
    });
    const worker = await startManagedRuntimeAttestationWorker(
      boot,
      undefined,
      undefined,
      undefined,
      undefined,
      { externalStorage: storage },
    );
    handles.push(worker);

    const pubHeaders = {
      ...authHeaders(boot),
      'x-qwen-managed-storage-revision': String(storage.registrationRevision),
      'x-qwen-managed-runtime-incarnation': boot.runtimeIncarnation,
    };
    const stopUrl = `${worker.ready.url}/internal/managed-runtime/v2/publication:stop-drained`;

    await installAndActivate(
      worker.ready.url,
      boot,
      authHeaders(boot),
      `terminal-${createHash('sha256').update('sess-busy-1:term-busy-1').digest('hex')}`,
      '.',
    );
    const termWs = await openTerminalWs(
      worker.ready.url,
      boot,
      'term-busy-1',
      'sess-busy-1',
    );
    // Only the original shell can expand the marker after the refused stop.
    const windows = process.platform === 'win32';
    const marker = windows ? '%QWEN_DRAIN_MARKER%' : '$QWEN_DRAIN_MARKER';
    termWs.send(`${windows ? 'set' : 'export'} QWEN_DRAIN_MARKER=pty\r`);
    await expectTerminalOutput(termWs, `echo ${marker}-before`, 'pty-before');

    // stop-drained must refuse with 409 managed_runtime_busy while the PTY is live.
    const busyRes = await postJson(stopUrl, pubHeaders, {
      protocolVersion: 2,
      channel: 'all',
    });
    expect(busyRes.status).toBe(409);
    expect(await busyRes.json()).toMatchObject({
      code: 'managed_runtime_busy',
    });

    await expectTerminalOutput(termWs, `echo ${marker}-after`, 'pty-after');

    // Release the terminal explicitly and wait for the worker to terminate the PTY.
    const closed = new Promise<void>((resolve) =>
      termWs.once('close', () => resolve()),
    );
    termWs.send(`\x00${JSON.stringify({ type: 'release' })}`);
    await closed;

    // Now stop-drained succeeds and seals future terminal admission.
    const drainedRes = await postJson(stopUrl, pubHeaders, {
      protocolVersion: 2,
      channel: 'all',
    });
    expect(drainedRes.status).toBe(200);
    expect(await drainedRes.json()).toMatchObject({
      protocolVersion: 2,
      state: 'drained',
      receipts: [],
    });

    await expect(
      openTerminalWs(worker.ready.url, boot, 'term-after-drain', 'sess-busy-1'),
    ).rejects.toMatchObject({ status: 503 });
  }, 30_000);
});
