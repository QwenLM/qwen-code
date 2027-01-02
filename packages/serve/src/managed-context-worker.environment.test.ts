/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { getShellConfiguration } from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import type { ManagedContextBoot } from './managed-context-envelope.js';
import { startManagedRuntimeAttestationWorker } from './managed-runtime-attestation-worker.js';

const fixtures = JSON.parse(
  fs.readFileSync(
    new URL('./contracts/managed-context-v1.fixtures.json', import.meta.url),
    'utf8',
  ),
) as {
  boot: ManagedContextBoot;
  attestationCases: Array<{ id: string; body: unknown }>;
  installationSequences: Array<{
    id: string;
    steps: Array<{ request: Record<string, unknown> }>;
  }>;
};

async function start(boot: ManagedContextBoot, route: string) {
  const worker = await startManagedRuntimeAttestationWorker(boot);
  onTestFinished(() => worker.close());
  return (body: unknown, negotiated = false, token = boot.token) =>
    fetch(`${worker.ready.url}/internal/managed-runtime/v3/${route}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'cache-control': 'no-store',
        'content-type': 'application/json',
        'x-qwen-managed-lease-id': boot.leaseId,
        'x-qwen-managed-lease-epoch': String(boot.epoch),
        ...(negotiated ? { 'X-Qwen-Managed-Worker-Environment': '1' } : {}),
      },
      body: JSON.stringify(body),
    });
}

function expectedEnvironment() {
  return {
    platform: process.platform,
    arch: process.arch,
    osVersion: `${os.type()} ${os.release()}`,
    shell: path
      .basename(getShellConfiguration().executable)
      .toLowerCase()
      .replace(/\.exe$/, ''),
    executionEnvironment: 'local',
  };
}

it('observes only the authenticated worker before any installation', async () => {
  const post = await start(fixtures.boot, 'attest');
  const request = fixtures.attestationCases.find(
    (c) => c.id === 'canonical',
  )!.body;
  const proof = await (await post(request)).json();
  expect(proof).not.toHaveProperty('workerEnvironment');
  const response = await post(request, true);
  expect(response.status).toBe(200);
  expect(await response.json()).toStrictEqual({
    ...proof,
    workerEnvironment: expectedEnvironment(),
  });
  const denied = await post(request, true, 'other-token');
  expect(denied.status).toBe(401);
  expect(await denied.json()).not.toHaveProperty('workerEnvironment');
  const invalid = await post({}, true);
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).not.toHaveProperty('workerEnvironment');
});

it('negotiates workerEnvironment only on successful installs without changing replay', async () => {
  const mountRoot = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'worker-env-')),
  );
  onTestFinished(() => fs.rmSync(mountRoot, { recursive: true, force: true }));
  const post = await start({ ...fixtures.boot, mountRoot }, 'context');
  const request = fixtures.installationSequences.find(
    (s) => s.id === 'installs-the-workspace-root',
  )!.steps[0].request;
  const legacy = await (await post(request)).json();
  expect(legacy).not.toHaveProperty('workerEnvironment');
  const result = await post(request, true);
  expect(result.status).toBe(200);
  expect(await result.json()).toStrictEqual({
    ...legacy,
    workerEnvironment: expectedEnvironment(),
  });
  expect(await (await post(request)).json()).toStrictEqual(legacy);
  const refused = await post({ ...request, workerEnvironment: {} }, true);
  expect(refused.status).toBe(400);
  expect(await refused.json()).not.toHaveProperty('workerEnvironment');
});
