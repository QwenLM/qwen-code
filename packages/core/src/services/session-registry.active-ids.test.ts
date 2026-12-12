/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readPidNamespaceId,
  readProcStartToken,
} from '../utils/process-liveness.js';
import {
  getSessionRegistryDir,
  listSessionRegistryActiveSessionIds,
  registerSession,
  SESSION_REGISTRY_SCHEMA_VERSION,
  unregisterSession,
} from './session-registry.js';

describe('listSessionRegistryActiveSessionIds', () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-sess-ids-'));
    vi.stubEnv('QWEN_HOME', tmpHome);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('returns empty when the registry directory does not exist', async () => {
    await expect(listSessionRegistryActiveSessionIds()).resolves.toEqual([]);
  });

  it('returns live and foreign-namespace session IDs while omitting provably dead local records', async () => {
    const reg = await registerSession({
      sessionId: 'live-local-session',
      cwd: tmpHome,
      slot: 'own',
    });
    const dir = getSessionRegistryDir();
    const ownNs = readPidNamespaceId();
    const ownStart = readProcStartToken(process.pid);
    const ownBoot = ownStart ? ownStart.split(':', 1)[0] : null;

    // Provably dead local record (same namespace & boot, dead PID).
    fs.writeFileSync(
      path.join(dir, '99999991.json'),
      JSON.stringify({
        schemaVersion: SESSION_REGISTRY_SCHEMA_VERSION,
        pid: 99999991,
        pidNs: ownNs,
        procStart: ownBoot ? `${ownBoot}:1` : null,
        sessionId: 'dead-local-session',
        cwd: tmpHome,
        name: 'dead',
        startedAt: Date.now(),
        qwenVersion: null,
      }),
    );

    if (process.platform === 'linux' && ownNs !== null) {
      // Foreign namespace record must be retained fail-closed.
      fs.writeFileSync(
        path.join(dir, '99999992.json'),
        JSON.stringify({
          schemaVersion: SESSION_REGISTRY_SCHEMA_VERSION,
          pid: 99999992,
          pidNs: ownNs + 1,
          procStart: ownStart,
          sessionId: 'foreign-ns-session',
          cwd: tmpHome,
          name: 'foreign',
          startedAt: Date.now(),
          qwenVersion: null,
        }),
      );
    }

    try {
      const ids = await listSessionRegistryActiveSessionIds();
      expect(ids).toContain('live-local-session');
      expect(ids).not.toContain('dead-local-session');
      if (process.platform === 'linux' && ownNs !== null) {
        expect(ids).toContain('foreign-ns-session');
      }
    } finally {
      await unregisterSession(reg.slot);
    }
  });

  it('fails closed by throwing on corrupt or newer-schema records', async () => {
    const dir = getSessionRegistryDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '12345.json'), '{not-json');
    await expect(listSessionRegistryActiveSessionIds()).rejects.toThrow(
      /Unreadable session registry record/,
    );

    fs.writeFileSync(
      path.join(dir, '12345.json'),
      JSON.stringify({
        schemaVersion: SESSION_REGISTRY_SCHEMA_VERSION + 1,
        pid: 12345,
        sessionId: 'future',
        cwd: tmpHome,
        name: 'future',
        startedAt: Date.now(),
      }),
    );
    await expect(listSessionRegistryActiveSessionIds()).rejects.toThrow(
      /Unsupported session registry schema/,
    );
  });
});
