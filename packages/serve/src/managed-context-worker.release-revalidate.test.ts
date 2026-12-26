/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MANAGED_CONTEXT_PROTOCOL,
  type ManagedContextBoot,
} from './managed-context-envelope.js';
import {
  startManagedRuntimeAttestationWorker,
  type ManagedRuntimeAttestationWorkerHandle,
} from './managed-runtime-attestation-worker.js';
import { ManagedContextMount } from './managed-context-worker.js';
import { computeManagedContextDigest } from './managed-workspace-binding.js';
import {
  WORKSPACE_ACTIVATION_ROUTE,
  WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CONTEXT_CONFIG_REF,
  WORKSPACE_EXECUTION_PROFILE,
} from './managed-workspace-activation.js';

const fixtures = JSON.parse(
  fs.readFileSync(
    path.join(
      import.meta.dirname,
      'contracts',
      'managed-context-v1.fixtures.json',
    ),
    'utf8',
  ),
) as { boot: ManagedContextBoot };
const BOOT = fixtures.boot;
const HEADERS = Object.freeze({
  authorization: `Bearer ${BOOT.token}`,
  'cache-control': 'no-store',
  'content-type': 'application/json',
  'x-qwen-managed-lease-id': BOOT.leaseId,
  'x-qwen-managed-lease-epoch': String(BOOT.epoch),
});
const CONTEXT = '/internal/managed-runtime/v3/context';
const EXECUTE = '/internal/managed-runtime/v2/execute';
const ACTIVATION = WORKSPACE_ACTIVATION_ROUTE.path;
const UNAVAILABLE = {
  code: 'managed_context_unavailable',
  error: 'Managed context directory is unavailable.',
};
const openWorkers = new Set<ManagedRuntimeAttestationWorkerHandle>();

afterEach(async () => {
  await Promise.all([...openWorkers].map((worker) => worker.close()));
  openWorkers.clear();
});

async function post(
  origin: string,
  route: string,
  body: unknown,
): Promise<Response> {
  return fetch(`${origin}${route}`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify(body),
  });
}

function installation(sessionId: string, cwdRelative: string) {
  const binding = {
    tenantId: BOOT.tenantId,
    workspaceId: BOOT.workspaceId,
    workspaceGeneration: BOOT.workspaceGeneration,
    storageId: BOOT.storageId,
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

function activation(
  request: ReturnType<typeof installation>,
  operation = 'activate',
) {
  return {
    protocolVersion: 1,
    operation,
    sessionId: request.sessionId,
    contextDigest: request.contextDigest,
    contextConfigRef: request.binding.contextConfigRef,
    profile: WORKSPACE_EXECUTION_PROFILE,
  };
}

function shell(sessionId: string, callId: string, command: string) {
  return {
    protocolVersion: 2,
    reference: {
      sessionId,
      promptId: 'prompt-1',
      callId,
      argsDigest: `digest-${callId}`,
    },
    toolName: 'run_shell_command',
    input: { command },
  };
}

describe('Managed Workspace release during directory revalidation', () => {
  it('refuses a Shell still waiting on directory revalidation after workspace release completes', async () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-release-revalidate-'),
    );
    try {
      fs.mkdirSync(path.join(root, 'child'));
      const worker = await startManagedRuntimeAttestationWorker({
        ...BOOT,
        mountRoot: root,
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      });
      openWorkers.add(worker);
      const origin = worker.ready.url;
      const request = installation('release-revalidate-race', 'child');
      expect((await post(origin, CONTEXT, request)).status).toBe(200);
      expect((await post(origin, ACTIVATION, activation(request))).status).toBe(
        200,
      );
      let entered!: () => void;
      let releaseGate!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const original = ManagedContextMount.prototype.revalidateDirectory;
      const spy = vi
        .spyOn(ManagedContextMount.prototype, 'revalidateDirectory')
        .mockImplementation(async function (this: ManagedContextMount, cwd) {
          entered();
          await gate;
          return original.call(this, cwd);
        });
      try {
        const call = shell(
          request.sessionId,
          'release-race',
          'echo proof > proof.txt',
        );
        const pending = post(origin, EXECUTE, call);
        pending.catch(() => undefined);
        await enteredPromise;
        const released = await post(
          origin,
          ACTIVATION,
          activation(request, 'release'),
        );
        expect(released.status).toBe(200);
        expect(await released.json()).toMatchObject({ active: false });
        releaseGate();
        const response = await pending;
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject(UNAVAILABLE);
        expect(fs.existsSync(path.join(root, 'child/proof.txt'))).toBe(false);
      } finally {
        releaseGate();
        spy.mockRestore();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('ManagedContextMount revalidateDirectory', () => {
  it('rejects files, missing directories, escapes, and a replaced root', async () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-mount-revalidate-')),
    );
    const replacedRoot = `${root}-replaced`;
    const escapeDir = path.join(
      path.dirname(root),
      `${path.basename(root)}-escape`,
    );
    try {
      fs.mkdirSync(path.join(root, 'child'));
      fs.mkdirSync(escapeDir);
      fs.writeFileSync(path.join(root, 'file'), 'x');
      const mount = new ManagedContextMount(root);
      expect(await mount.revalidateDirectory('.')).toBe(true);
      expect(await mount.revalidateDirectory('child')).toBe(true);
      expect(await mount.revalidateDirectory('file')).toBe(false);
      expect(await mount.revalidateDirectory('missing')).toBe(false);
      expect(
        await mount.revalidateDirectory(`../${path.basename(escapeDir)}`),
      ).toBe(false);

      fs.renameSync(root, replacedRoot);
      fs.mkdirSync(path.join(root, 'child'), { recursive: true });
      expect(await mount.revalidateDirectory('child')).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(replacedRoot, { recursive: true, force: true });
      fs.rmSync(escapeDir, { recursive: true, force: true });
    }
  });
});
