/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import type express from 'express';
import { createServer } from 'node:http';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { runQwenServe } from './run-qwen-serve.js';
// The daemon loads its runtime modules lazily, so their transform no longer
// happens during collection. Preload them here to keep it out of the per-test
// budget.
import './core-runtime.js';
import * as serverModule from './server.js';
import * as settingsRuntime from '@qwen-code/settings/config/settings.js';
import { resetServeFastPathHomeEnvBootstrapForTesting } from './fast-path-settings.js';
import { resetEnvironmentSnapshotForTesting } from '@qwen-code/settings/config/environment-snapshot.js';
import type {
  BridgeDaemonStatusSnapshot,
  HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { DAEMON_PREFERRED_PORT_ENV } from '@qwen-code/settings/config/shared-env-keys.js';
import {
  removeDaemonDiscovery,
  writeDaemonDiscovery,
  type DaemonDiscoveryRecord,
} from './daemon-discovery.js';
import { processStartTime } from './daemon-identity.js';

// Same isolation as run-qwen-serve.test.ts: keep the SessionService chain
// out of this suite's runtime build.
vi.mock('./server/session-pr-refresh.js', () => {
  throw new Error('Cannot find module session-pr-refresh (test isolation)');
});

// Discovery records resolve under QWEN_RUNTIME_DIR, which wins over
// QWEN_HOME. Pin it to a throwaway directory so a run never reads or writes a
// real daemon's records.
const originalTestRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
const isolatedTestRuntimeDir = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), 'qws-port-conflict-tests-')),
);
process.env['QWEN_RUNTIME_DIR'] = isolatedTestRuntimeDir;

afterAll(() => {
  if (originalTestRuntimeDir === undefined) {
    delete process.env['QWEN_RUNTIME_DIR'];
  } else {
    process.env['QWEN_RUNTIME_DIR'] = originalTestRuntimeDir;
  }
  fs.rmSync(isolatedTestRuntimeDir, { recursive: true, force: true });
});

const BASE_BRIDGE_SNAPSHOT: BridgeDaemonStatusSnapshot = {
  limits: {
    maxSessions: 20,
    maxPendingPromptsPerSession: 5,
    eventRingSize: 8_000,
    eventRingMaxBytes: 8 * 1024 * 1024,
    compactedReplayMaxBytes: 4 * 1024 * 1024,
    maxJournalEvents: 10_000,
    maxJournalBytes: 8 * 1024 * 1024,
    journalGrowth: null,
    channelIdleTimeoutMs: 0,
    sessionIdleTimeoutMs: 1_800_000,
    sessionPromptSettledCloseGraceMs: 0,
  },
  sessionCount: 0,
  pendingPermissionCount: 0,
  channelLive: true,
  permissionPolicy: 'first-responder',
  sessions: [],
};

function makeFakeBridge(): HttpAcpBridge {
  return {
    spawnOrAttach: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
    killAllSync: vi.fn(),
    getSession: vi.fn(),
    getAllSessions: vi.fn().mockReturnValue([]),
    publishWorkspaceEvent: vi.fn(),
    getEventRing: vi.fn().mockReturnValue({ getAll: () => [] }),
    resume: vi.fn(),
    preheat: vi.fn().mockResolvedValue(undefined),
    isChannelLive: vi.fn().mockReturnValue(true),
    getDaemonStatusSnapshot: vi.fn().mockReturnValue(BASE_BRIDGE_SNAPSHOT),
  } as unknown as HttpAcpBridge;
}

describe('runQwenServe requested-port daemon conflict', () => {
  let tmpDir: string | undefined;
  let qwenHome: string | undefined;
  let previousQwenHome: string | undefined;

  beforeEach(() => {
    previousQwenHome = process.env['QWEN_HOME'];
    qwenHome = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-port-conflict-home-')),
    );
    process.env['QWEN_HOME'] = qwenHome;
    resetServeFastPathHomeEnvBootstrapForTesting();
    settingsRuntime.resetHomeEnvBootstrapForTesting();
  });

  afterEach(() => {
    process.env['QWEN_RUNTIME_DIR'] = isolatedTestRuntimeDir;
    vi.restoreAllMocks();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
    if (qwenHome) {
      fs.rmSync(qwenHome, { recursive: true, force: true });
      qwenHome = undefined;
    }
    if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = previousQwenHome;
    previousQwenHome = undefined;
    resetServeFastPathHomeEnvBootstrapForTesting();
    settingsRuntime.resetHomeEnvBootstrapForTesting();
  });

  it.each([
    '127.0.0.1',
    '0.0.0.0',
    '[::]',
    '[::ffff:127.0.0.1]',
    '[::ffff:0.0.0.0]',
  ])('fails fast for a live daemon at %s', async (holderHostname) => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-port-holder-')),
    );
    const startedAt = processStartTime(process.pid);
    expect(startedAt).toBeDefined();
    // A legacy date string carries a parseable trailing comment — a record
    // field is same-user writable, so ESC bytes must never reach the
    // printed refusal.
    const esc = String.fromCharCode(27);
    const bel = String.fromCharCode(7);
    const maliciousStartedAt = new Date(startedAt!)
      .toString()
      .replace(/\([^)]*\)$/, `(${esc}[2J${esc}]0;pwned${bel})`);
    expect(Number.isFinite(Date.parse(maliciousStartedAt))).toBe(true);
    const holder: DaemonDiscoveryRecord = {
      v: 1,
      pid: process.pid,
      port: 4170,
      hostname: holderHostname,
      url: 'http://' + holderHostname + ':4170',
      workspaces: [tmpDir],
      primaryWorkspace: tmpDir,
      startedAt: maliciousStartedAt,
      auth: 'none',
    };
    writeDaemonDiscovery(holder);
    const portsAttempted: number[] = [];
    const stderrWrites: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        stderrWrites.push(String(chunk));
        return true;
      });
    vi.spyOn(serverModule, 'createServeApp').mockReturnValue({
      locals: {},
    } as unknown as express.Application);
    const testServer = createServer();
    testServer.listen = vi.fn((port: number) => {
      portsAttempted.push(port);
      const err = new Error('address in use') as NodeJS.ErrnoException;
      err.code = 'EADDRINUSE';
      setImmediate(() => testServer.emit('error', err));
      return testServer;
    }) as unknown as typeof testServer.listen;

    let rejection: unknown;
    try {
      await runQwenServe(
        {
          port: 4170,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace: tmpDir,
          serveWebShell: false,
        },
        {
          bridge: makeFakeBridge(),
          httpServerFactory: () => testServer,
          resolveOnListen: true,
        },
      );
    } catch (error) {
      rejection = error;
    } finally {
      stderrSpy.mockRestore();
      removeDaemonDiscovery(4170);
    }
    expect(rejection).toBeInstanceOf(Error);
    const message = (rejection as Error).message;
    expect(message).toMatch(/held by a live qwen serve daemon/);
    expect(message).not.toContain('\u001b');
    expect(message).toContain(
      new Date(Date.parse(maliciousStartedAt)).toISOString(),
    );
    expect(message).not.toMatch(/^qwen serve: /);
    expect(portsAttempted).toEqual([4170]);
    // The refusal reaches stderr once by design — the daemon startup-failed
    // log entry. Counting (not absence) is what catches a re-added
    // in-branch print: the message carries no prefix, so a stray copy
    // matches neither caller-format pattern.
    expect(
      stderrWrites.filter((w) =>
        w.includes('held by a live qwen serve daemon'),
      ),
    ).toHaveLength(1);
  });

  it.each([
    {
      reason: 'the holder cannot be verified',
      verified: false,
      preferred: false,
      holderHostname: '127.0.0.1',
    },
    {
      reason: 'the port is preferred',
      verified: true,
      preferred: true,
      holderHostname: '127.0.0.1',
    },
    {
      reason: 'the holder is bound to a different address',
      verified: true,
      preferred: false,
      holderHostname: '[::1]',
    },
    {
      reason: 'an IPv4 wildcard holder cannot occupy the IPv6 bind address',
      verified: true,
      preferred: false,
      holderHostname: '0.0.0.0',
      bindAddress: '::1',
    },
    {
      reason:
        'a mapped IPv4 wildcard holder cannot occupy the IPv6 bind address',
      verified: true,
      preferred: false,
      holderHostname: '[::ffff:0.0.0.0]',
      bindAddress: '::1',
    },
  ])(
    'keeps bumping ports when $reason',
    async ({
      verified,
      preferred,
      holderHostname,
      bindAddress = '127.0.0.1',
    }) => {
      tmpDir = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'qws-stale-holder-')),
      );
      const holderWorkspace = path.join(tmpDir, 'other-workspace');
      const startedAt = verified
        ? processStartTime(process.pid)
        : Date.now() - 20 * 60_000;
      expect(startedAt).toBeDefined();
      const holder: DaemonDiscoveryRecord = {
        v: 1,
        pid: process.pid,
        port: 4170,
        hostname: holderHostname,
        url: 'http://' + holderHostname + ':4170',
        workspaces: [holderWorkspace],
        primaryWorkspace: holderWorkspace,
        startedAt: new Date(startedAt!).toISOString(),
        auth: 'none',
      };
      writeDaemonDiscovery(holder);
      const portsAttempted: number[] = [];
      const stderrWrites: string[] = [];
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation((chunk) => {
          stderrWrites.push(String(chunk));
          return true;
        });
      vi.spyOn(serverModule, 'createServeApp').mockReturnValue({
        locals: {},
      } as unknown as express.Application);
      const testServer = createServer();
      const nativeListen = testServer.listen.bind(testServer);
      testServer.listen = vi.fn((port: number) => {
        portsAttempted.push(port);
        if (portsAttempted.length === 1) {
          const err = Object.assign(new Error('address in use'), {
            code: 'EADDRINUSE',
            address: bindAddress,
          });
          setImmediate(() => testServer.emit('error', err));
        } else {
          nativeListen(0, '127.0.0.1');
        }
        return testServer;
      }) as unknown as typeof testServer.listen;

      resetEnvironmentSnapshotForTesting();
      vi.stubEnv(DAEMON_PREFERRED_PORT_ENV, preferred ? '1' : undefined);
      const handle = await runQwenServe(
        {
          port: 4170,
          hostname: 'localhost',
          mode: 'http-bridge',
          workspace: tmpDir,
          serveWebShell: false,
        },
        {
          bridge: makeFakeBridge(),
          httpServerFactory: () => testServer,
          resolveOnListen: true,
        },
      ).finally(() => {
        vi.unstubAllEnvs();
        resetEnvironmentSnapshotForTesting();
        stderrSpy.mockRestore();
        removeDaemonDiscovery(4170);
      });

      try {
        expect(portsAttempted).toEqual([4170, 4171]);
        expect(handle.server.listening).toBe(true);
        expect(
          stderrWrites.some((w) =>
            w.includes('port 4170 is in use, trying 4171'),
          ),
        ).toBe(true);
      } finally {
        await handle.close();
      }
    },
  );

  it('refuses a live holder even on the unbumpable --port 65535', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-port-max-')),
    );
    const startedAt = processStartTime(process.pid);
    expect(startedAt).toBeDefined();
    const holder: DaemonDiscoveryRecord = {
      v: 1,
      pid: process.pid,
      port: 65535,
      hostname: '127.0.0.1',
      url: 'http://127.0.0.1:65535',
      workspaces: [tmpDir],
      primaryWorkspace: tmpDir,
      startedAt: new Date(startedAt!).toISOString(),
      auth: 'none',
    };
    writeDaemonDiscovery(holder);
    const portsAttempted: number[] = [];
    vi.spyOn(serverModule, 'createServeApp').mockReturnValue({
      locals: {},
    } as unknown as express.Application);
    const testServer = createServer();
    testServer.listen = vi.fn((port: number) => {
      portsAttempted.push(port);
      const err = new Error('address in use') as NodeJS.ErrnoException;
      err.code = 'EADDRINUSE';
      setImmediate(() => testServer.emit('error', err));
      return testServer;
    }) as unknown as typeof testServer.listen;

    let rejection: unknown;
    try {
      await runQwenServe(
        {
          port: 65535,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace: tmpDir,
          serveWebShell: false,
        },
        {
          bridge: makeFakeBridge(),
          httpServerFactory: () => testServer,
          resolveOnListen: true,
        },
      );
    } catch (error) {
      rejection = error;
    } finally {
      removeDaemonDiscovery(65535);
    }
    expect(rejection).toBeInstanceOf(Error);
    const message = (rejection as Error).message;
    expect(message).toMatch(/held by a live qwen serve daemon/);
    expect(message).not.toContain('EADDRINUSE');
    expect(portsAttempted).toEqual([65535]);
  });

  it('keeps bumping past a fallback candidate that names a live daemon', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-bump-past-')),
    );
    // A verified holder record on a fallback candidate must not refuse: the
    // operator never named port 4171, so the start keeps looking for a port.
    const startedAt = processStartTime(process.pid);
    expect(startedAt).toBeDefined();
    const candidate: DaemonDiscoveryRecord = {
      v: 1,
      pid: process.pid,
      port: 4171,
      hostname: '127.0.0.1',
      url: 'http://127.0.0.1:4171',
      workspaces: [tmpDir],
      primaryWorkspace: tmpDir,
      startedAt: new Date(startedAt!).toISOString(),
      auth: 'none',
    };
    writeDaemonDiscovery(candidate);
    const portsAttempted: number[] = [];
    vi.spyOn(serverModule, 'createServeApp').mockReturnValue({
      locals: {},
    } as unknown as express.Application);
    const testServer = createServer();
    const nativeListen = testServer.listen.bind(testServer);
    testServer.listen = vi.fn((port: number) => {
      portsAttempted.push(port);
      if (portsAttempted.length < 3) {
        const err = new Error('address in use') as NodeJS.ErrnoException;
        err.code = 'EADDRINUSE';
        setImmediate(() => testServer.emit('error', err));
      } else {
        nativeListen(0, '127.0.0.1');
      }
      return testServer;
    }) as unknown as typeof testServer.listen;

    const handle = await runQwenServe(
      {
        port: 4170,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: tmpDir,
        serveWebShell: false,
      },
      {
        bridge: makeFakeBridge(),
        httpServerFactory: () => testServer,
        resolveOnListen: true,
      },
    );

    try {
      expect(portsAttempted).toEqual([4170, 4171, 4172]);
      expect(handle.server.listening).toBe(true);
    } finally {
      await handle.close();
      removeDaemonDiscovery(4171);
    }
  });
});
