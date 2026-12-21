/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersonalWorkerConfig } from './personal-worker-policy.js';

const { probeRuntimePresence } = vi.hoisted(() => ({
  probeRuntimePresence: vi.fn(),
}));

vi.mock('./personal-worker-runtime-presence.js', async () => {
  const actual = await vi.importActual<
    typeof import('./personal-worker-runtime-presence.js')
  >('./personal-worker-runtime-presence.js');
  return { ...actual, probeRuntimePresence };
});

import { PersonalWorkerAgent } from './personal-worker-agent.js';

describe('Personal NAT Worker unknown presence fail-closed behavior', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    probeRuntimePresence.mockReset();
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('returns 503 instead of absent or stopped when presence cannot be verified', async () => {
    probeRuntimePresence.mockResolvedValue({
      state: 'unknown',
      reason: 'presence_directory_unverified',
    });
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pw-observe-'));
    tempDirs.push(tempDir);
    const config: PersonalWorkerConfig = {
      version: 1,
      serverUrl: 'https://cloud.example.com',
      nodeId: 'pwn_unknown_presence',
      deviceToken: 'qw_wrk_pwn_unknown_presence.token',
      displayName: 'Unknown Presence Box',
      allowedRoots: [tempDir],
      allowShell: false,
    };
    const agent = new PersonalWorkerAgent({
      config,
      clientVersion: '0.31.0',
    });
    try {
      const observed = await agent.handleRequest({
        requestId: 'observe-unknown',
        kind: 'OBSERVE',
        method: 'POST',
        path: '/observe',
        headers: {},
        body: JSON.stringify({ runtimeInstanceId: 'rt-unknown-observe' }),
      });
      expect(observed.status).toBe(503);
      expect(observed.errorCode).toBe('runtime_presence_unverified');

      const stopped = await agent.handleRequest({
        requestId: 'stop-unknown',
        kind: 'OBSERVE',
        method: 'POST',
        path: '/stop',
        headers: {},
        body: JSON.stringify({ runtimeInstanceId: 'rt-unknown-stop' }),
      });
      expect(stopped.status).toBe(503);
      expect(stopped.errorCode).toBe('runtime_presence_unverified');

      const runtimeRequest = await agent.handleRequest({
        requestId: 'runtime-unknown',
        kind: 'RUNTIME_HTTP',
        method: 'POST',
        path: '/internal/managed-runtime/v3/attest',
        headers: {
          Authorization: 'Bearer unknown-presence-token',
          'X-Qwen-Personal-Runtime-Instance': 'rt-unknown-runtime',
        },
        body: '{}',
      });
      expect(runtimeRequest.status).toBe(503);
      expect(runtimeRequest.errorCode).toBe('runtime_presence_unverified');
      expect(probeRuntimePresence).toHaveBeenCalledTimes(3);
    } finally {
      await agent.close();
    }
  });
});
