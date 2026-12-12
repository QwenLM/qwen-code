/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  registerSession,
  unregisterSession,
} from '@qwen-code/qwen-code-core/services/session-registry.js';
import {
  SessionWriterLease,
  SessionWriterUnavailableError,
} from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import {
  readPidNamespaceId,
  readProcStartToken,
} from '@qwen-code/qwen-code-core/utils/process-liveness.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDaemonHousekeepingController,
  daemonHousekeepingMarkerPath,
  daemonRuntimeBaseRegistryDir,
} from './daemon-housekeeping.js';
import {
  defaultSettings,
  writeActiveSessionWriterLock,
} from './daemon-housekeeping.test-helpers.js';
import type { WorkspaceRegistry } from './workspace-registry.js';

const UUID_OLD = '11111111-1111-4111-8111-111111111111';
const UUID_ACTIVE = '22222222-2222-4222-8222-222222222222';

describe('daemon housekeeping session-writer lock protection', () => {
  let rootDir: string;
  let qwenHome: string;
  let controller: ReturnType<typeof createDaemonHousekeepingController>;
  const nowMs = Date.parse('2026-12-10T12:00:00.000Z');
  const oldDate = new Date(nowMs - 40 * 24 * 60 * 60 * 1000);

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-daemon-lock-'));
    qwenHome = path.join(rootDir, 'qwen-home');
    const primaryWorkspace = path.join(rootDir, 'workspace');
    fs.mkdirSync(qwenHome, { recursive: true });
    fs.mkdirSync(primaryWorkspace, { recursive: true });
    vi.stubEnv('QWEN_HOME', qwenHome);
    vi.stubEnv(
      'QWEN_CODE_MANAGED_NPM_ROOT',
      path.join(qwenHome, 'updates/npm'),
    );
    vi.stubEnv('QWEN_CODE_MANAGED_NPM_PIN', '');
    Storage.setRuntimeBaseDir(qwenHome);
    const runtime = {
      workspaceCwd: primaryWorkspace,
      primary: true,
      trusted: true,
      sessionRuntimeBaseDir: qwenHome,
      bridge: {
        getDaemonStatusSnapshot: () => ({ sessions: [] }),
      },
    };
    controller = createDaemonHousekeepingController({
      primaryWorkspace,
      workspaceRegistry: {
        list: () => [runtime],
        listAll: () => [runtime],
      } as unknown as WorkspaceRegistry,
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: () => defaultSettings(),
      now: () => nowMs,
    });
  });

  afterEach(async () => {
    await controller.stop();
    Storage.setRuntimeBaseDir(null);
    vi.unstubAllEnvs();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function seedOldSession(sessionId: string) {
    const fh = path.join(qwenHome, 'file-history', sessionId);
    fs.mkdirSync(fh, { recursive: true });
    fs.writeFileSync(path.join(fh, 'snapshot'), 'x');
    fs.utimesSync(fh, oldDate, oldDate);
    const debugRoot = Storage.getGlobalDebugDir();
    fs.mkdirSync(debugRoot, { recursive: true });
    const log = path.join(debugRoot, `${sessionId}.txt`);
    fs.writeFileSync(log, 'x');
    fs.utimesSync(log, oldDate, oldDate);
    return { fh, log };
  }

  it('reclaims dead-local-owner artifacts while preserving live foreign sessions', async () => {
    const live = seedOldSession('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    const dead = seedOldSession('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    const liveLock = writeActiveSessionWriterLock(
      qwenHome,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      process.pid,
    );
    writeActiveSessionWriterLock(
      qwenHome,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      99_999_999,
    );

    const report = await controller.runCleanup({
      categories: ['file-history', 'debug-logs'],
    });
    expect(report.categories.every((entry) => !entry.skipped)).toBe(true);
    expect(fs.existsSync(live.fh)).toBe(true);
    expect(fs.existsSync(live.log)).toBe(true);
    expect(fs.existsSync(dead.fh)).toBe(false);
    expect(fs.existsSync(dead.log)).toBe(false);

    fs.unlinkSync(liveLock);
    await controller.runCleanup({
      categories: ['file-history', 'debug-logs'],
      force: true,
    });
    expect(fs.existsSync(live.fh)).toBe(false);
    expect(fs.existsSync(live.log)).toBe(false);
  });

  it('uses real active/sealed writer records and supported legacy lock shapes', async () => {
    const active = seedOldSession(UUID_ACTIVE);
    const legacy = seedOldSession(UUID_OLD);
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: qwenHome,
      sessionId: UUID_ACTIVE,
      transcriptPath: path.join(
        qwenHome,
        'transcripts',
        'active-session.jsonl',
      ),
      processKind: 'daemon',
    });
    const realActive = JSON.parse(
      fs.readFileSync(
        path.join(qwenHome, 'tmp/session-writer-locks', `${UUID_ACTIVE}.lock`),
        'utf8',
      ),
    ) as Record<string, unknown>;
    const legacyPath = path.join(
      qwenHome,
      'tmp/session-writer-locks',
      `${UUID_OLD}.lock`,
    );
    fs.writeFileSync(
      legacyPath,
      JSON.stringify({
        ...realActive,
        schema_version: 1,
        state: undefined,
        session_id: UUID_OLD,
        owner_id: 'legacy-test-owner',
        pid_namespace_id: undefined,
        process_start_identity: undefined,
      }),
    );

    const activeReport = await controller.runCleanup({
      categories: ['file-history', 'debug-logs'],
    });
    expect(activeReport.categories.every((entry) => !entry.skipped)).toBe(true);
    expect(fs.existsSync(active.fh)).toBe(true);
    expect(fs.existsSync(legacy.fh)).toBe(true);

    await lease.sealForHandoff();
    fs.unlinkSync(legacyPath);
    const sealed = await controller.runCleanup({
      categories: ['file-history', 'debug-logs'],
    });
    expect(sealed.categories.every((entry) => !entry.skipped)).toBe(true);
    expect(fs.existsSync(active.fh)).toBe(false);
    expect(fs.existsSync(legacy.fh)).toBe(false);
  });

  it('uses a real same-stem writer lock to protect an eligible pseudo debug log', async () => {
    const debugRoot = Storage.getGlobalDebugDir();
    fs.mkdirSync(debugRoot, { recursive: true });
    const debugLog = path.join(debugRoot, 'workspace-mcp-discovery.txt');
    fs.writeFileSync(debugLog, 'still active');
    fs.utimesSync(debugLog, oldDate, oldDate);
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: qwenHome,
      sessionId: 'workspace-mcp-discovery',
      transcriptPath: path.join(qwenHome, 'transcripts', 'mcp-discovery.jsonl'),
      processKind: 'daemon',
    });

    const active = await controller.runCleanup({ categories: ['debug-logs'] });
    expect(active.categories[0]).toMatchObject({ removed: 0, errors: 0 });
    expect(fs.existsSync(debugLog)).toBe(true);

    await lease.sealForHandoff();
    const sealed = await controller.runCleanup({ categories: ['debug-logs'] });
    expect(sealed.categories[0]).toMatchObject({ removed: 1, errors: 0 });
    expect(fs.existsSync(debugLog)).toBe(false);
  });

  it.each(['schema-invalid', 'unparsable JSON'])(
    'fails closed and preserves artifacts for a %s lock',
    async (flavor) => {
      const artifacts = seedOldSession(UUID_ACTIVE);
      const lockPath = writeActiveSessionWriterLock(
        qwenHome,
        UUID_ACTIVE,
        process.pid,
        flavor === 'schema-invalid'
          ? { owner_id: undefined, process_kind: undefined }
          : {},
      );
      if (flavor === 'unparsable JSON') {
        fs.writeFileSync(lockPath, '{"schema_version": 2, "state": "active"');
      }

      const report = await controller.runCleanup({
        categories: ['file-history', 'debug-logs', 'subagents'],
        reason: 'scheduled',
        force: false,
      });
      for (const category of ['file-history', 'debug-logs', 'subagents']) {
        expect(
          report.categories.find((entry) => entry.category === category),
        ).toMatchObject({
          skipped: true,
          skipReason: 'session_enumeration_unavailable',
        });
      }
      expect(fs.existsSync(artifacts.fh)).toBe(true);
      expect(fs.existsSync(artifacts.log)).toBe(true);
      expect(
        fs.existsSync(daemonHousekeepingMarkerPath(rootDir + '/workspace')),
      ).toBe(false);
      await expect(
        SessionWriterLease.isLockLive(qwenHome, UUID_ACTIVE),
      ).rejects.toBeInstanceOf(SessionWriterUnavailableError);

      fs.unlinkSync(lockPath);
      await controller.runCleanup({
        categories: ['file-history', 'debug-logs'],
      });
      expect(fs.existsSync(artifacts.fh)).toBe(false);
      expect(fs.existsSync(artifacts.log)).toBe(false);
    },
  );

  it('fails closed when an active lock filename and session_id mismatch', async () => {
    const active = seedOldSession(UUID_ACTIVE);
    const old = seedOldSession(UUID_OLD);
    const mismatchedLock = writeActiveSessionWriterLock(
      qwenHome,
      UUID_ACTIVE,
      process.pid,
      { session_id: UUID_OLD },
    );

    const report = await controller.runCleanup({
      reason: 'scheduled',
      force: false,
    });
    for (const category of ['file-history', 'debug-logs', 'subagents']) {
      expect(
        report.categories.find((entry) => entry.category === category),
      ).toMatchObject({
        skipped: true,
        skipReason: 'session_enumeration_unavailable',
      });
    }
    expect(fs.existsSync(active.fh)).toBe(true);
    expect(fs.existsSync(old.fh)).toBe(true);
    expect(
      fs.existsSync(daemonHousekeepingMarkerPath(rootDir + '/workspace')),
    ).toBe(false);

    fs.unlinkSync(mismatchedLock);
    const control = await controller.runCleanup({
      categories: ['file-history', 'debug-logs'],
    });
    expect(control.categories.every((entry) => !entry.skipped)).toBe(true);
    expect(fs.existsSync(old.fh)).toBe(false);
    expect(fs.existsSync(active.fh)).toBe(false);
  });

  it.skipIf(process.platform !== 'linux')(
    'uses host, namespace and start identity instead of a bare PID for active locks',
    async () => {
      const ids = {
        namespace: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        host: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        missingIdentity: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        reusedPid: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      };
      for (const sid of Object.values(ids)) seedOldSession(sid);
      const namespaceId = readPidNamespaceId();
      const startToken = readProcStartToken(process.pid);
      expect(namespaceId).not.toBeNull();
      expect(startToken).not.toBeNull();
      const protectedIds = [ids.namespace, ids.host, ids.missingIdentity];
      const locks = [
        writeActiveSessionWriterLock(qwenHome, ids.namespace, 99_999_999, {
          pid_namespace_id: namespaceId! + 1,
        }),
        writeActiveSessionWriterLock(qwenHome, ids.host, 99_999_999, {
          hostname: `foreign-${os.hostname()}`,
        }),
        writeActiveSessionWriterLock(
          qwenHome,
          ids.missingIdentity,
          99_999_999,
          { process_start_identity: undefined, pid_namespace_id: undefined },
        ),
      ];
      writeActiveSessionWriterLock(qwenHome, ids.reusedPid, process.pid, {
        process_start_identity: `linux:${startToken!.split(':')[0]}:0`,
      });

      const report = await controller.runCleanup({
        categories: ['file-history', 'debug-logs'],
      });
      expect(report.categories.every((entry) => !entry.skipped)).toBe(true);
      for (const sid of protectedIds) {
        expect(fs.existsSync(path.join(qwenHome, 'file-history', sid))).toBe(
          true,
        );
      }
      expect(
        fs.existsSync(path.join(qwenHome, 'file-history', ids.reusedPid)),
      ).toBe(false);

      for (const lock of locks) fs.unlinkSync(lock);
      await controller.runCleanup({
        categories: ['file-history', 'debug-logs'],
      });
      for (const sid of protectedIds) {
        expect(fs.existsSync(path.join(qwenHome, 'file-history', sid))).toBe(
          false,
        );
      }
    },
  );

  it('protects global file-history for a live foreign session whose lock lives in a sibling daemon external runtime base (R5-1)', async () => {
    const siblingBase = path.join(rootDir, 'sibling-runtime');
    const siblingWorkspace = path.join(rootDir, 'sibling-workspace');
    fs.mkdirSync(siblingBase, { recursive: true });
    fs.mkdirSync(siblingWorkspace, { recursive: true });

    const foreignSid = '12121212-1212-4121-8121-121212121212';
    const staleSid = '34343434-3434-4343-8343-343434343434';
    const foreignArtifacts = seedOldSession(foreignSid);
    const staleArtifacts = seedOldSession(staleSid);

    const siblingRuntime = {
      workspaceCwd: siblingWorkspace,
      primary: true,
      trusted: true,
      sessionRuntimeBaseDir: siblingBase,
      bridge: {
        getDaemonStatusSnapshot: () => ({ sessions: [] }),
      },
    };
    const siblingController = createDaemonHousekeepingController({
      primaryWorkspace: siblingWorkspace,
      workspaceRegistry: {
        list: () => [siblingRuntime],
        listAll: () => [siblingRuntime],
      } as unknown as WorkspaceRegistry,
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: () => defaultSettings(),
      startupDelayMs: 60 * 60 * 1000,
      now: () => nowMs,
    });

    const lockPath = writeActiveSessionWriterLock(
      siblingBase,
      foreignSid,
      process.pid,
    );
    siblingController.start();
    try {
      const report = await controller.runCleanup({
        categories: ['file-history'],
      });
      expect(report.categories[0]?.skipped).toBeUndefined();
      expect(fs.existsSync(foreignArtifacts.fh)).toBe(true);
      expect(fs.existsSync(staleArtifacts.fh)).toBe(false);
    } finally {
      await siblingController.stop();
      fs.rmSync(lockPath, { force: true });
    }

    // Negative control: once the sibling stops and releases its lock, the old
    // file-history entry is reclaimed.
    await controller.runCleanup({ categories: ['file-history'] });
    expect(fs.existsSync(foreignArtifacts.fh)).toBe(false);
  });

  it('protects global file-history for sessions registered in machine-global $QWEN_HOME/sessions and default $QWEN_HOME locks when running under a custom QWEN_RUNTIME_DIR (R5-1)', async () => {
    const customRuntime = path.join(rootDir, 'daemon-a-runtime');
    fs.mkdirSync(customRuntime, { recursive: true });
    Storage.setRuntimeBaseDir(customRuntime);

    const customWs = path.join(rootDir, 'custom-ws');
    fs.mkdirSync(customWs, { recursive: true });
    const customRuntimeObj = {
      workspaceCwd: customWs,
      primary: true,
      trusted: true,
      sessionRuntimeBaseDir: customRuntime,
      bridge: {
        getDaemonStatusSnapshot: () => ({ sessions: [] }),
      },
    };
    const customController = createDaemonHousekeepingController({
      primaryWorkspace: customWs,
      workspaceRegistry: {
        list: () => [customRuntimeObj],
        listAll: () => [customRuntimeObj],
      } as unknown as WorkspaceRegistry,
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: () => defaultSettings(),
      now: () => nowMs,
    });

    const regSid = '56565656-5656-4565-8565-565656565656';
    const defaultLockSid = '78787878-7878-4787-8787-787878787878';
    const regArtifacts = seedOldSession(regSid);
    const defaultLockArtifacts = seedOldSession(defaultLockSid);
    const staleArtifacts = seedOldSession(UUID_OLD);

    const registration = await registerSession({
      sessionId: regSid,
      cwd: customWs,
      slot: 'own',
    });
    const defaultLockPath = writeActiveSessionWriterLock(
      qwenHome,
      defaultLockSid,
      process.pid,
    );

    try {
      const report = await customController.runCleanup({
        categories: ['file-history'],
      });
      expect(report.categories[0]?.skipped).toBeUndefined();
      expect(fs.existsSync(regArtifacts.fh)).toBe(true);
      expect(fs.existsSync(defaultLockArtifacts.fh)).toBe(true);
      expect(fs.existsSync(staleArtifacts.fh)).toBe(false);
    } finally {
      await unregisterSession(registration.slot);
      fs.rmSync(defaultLockPath, { force: true });
      await customController.stop();
    }
  });

  it('fails closed on file-history when a sibling runtime-base registration is corrupt or points to an unreachable foreign path (R5-1)', async () => {
    const staleArtifacts = seedOldSession(UUID_OLD);
    const regDir = daemonRuntimeBaseRegistryDir();
    fs.mkdirSync(regDir, { recursive: true });
    const regFile = path.join(regDir, '99999991-abcdef0123456789.json');

    // Corrupt sibling registration -> fail closed on file-history and do not stamp marker.
    fs.writeFileSync(regFile, '{corrupt');
    const badRegReport = await controller.runCleanup({
      reason: 'scheduled',
      force: false,
    });
    expect(
      badRegReport.categories.find((c) => c.category === 'file-history'),
    ).toMatchObject({
      skipped: true,
      skipReason: 'session_enumeration_unavailable',
    });
    expect(fs.existsSync(staleArtifacts.fh)).toBe(true);
    expect(
      fs.existsSync(
        daemonHousekeepingMarkerPath(path.join(rootDir, 'workspace')),
      ),
    ).toBe(false);

    if (process.platform === 'linux') {
      const ownNs = readPidNamespaceId();
      const ownStart = readProcStartToken(process.pid);
      fs.writeFileSync(
        regFile,
        JSON.stringify({
          v: 1,
          pid: 99999991,
          pidNs: ownNs! + 1,
          procStart: ownStart,
          runtimeBaseDirs: [path.join(rootDir, 'container-only-runtime')],
        }),
      );
      const foreignReport = await controller.runCleanup({
        reason: 'scheduled',
        force: false,
      });
      expect(
        foreignReport.categories.find((c) => c.category === 'file-history'),
      ).toMatchObject({
        skipped: true,
        skipReason: 'session_enumeration_unavailable',
      });
      expect(fs.existsSync(staleArtifacts.fh)).toBe(true);
    }

    fs.rmSync(regFile, { force: true });
  });

  it('does not stamp the throttle marker when updates prune hits ELOCKED contention or debug root is unreadable (R5-14, R5-15)', async () => {
    const launcherDir = path.join(
      qwenHome,
      'updates',
      'npm',
      '574c8526593fb595',
    );
    const versionsDir = path.join(launcherDir, 'versions');
    fs.mkdirSync(path.join(versionsDir, '0.29.2'), { recursive: true });
    const activeFile = path.join(launcherDir, 'active.json');
    fs.writeFileSync(activeFile, JSON.stringify({ version: '0.29.2' }));

    const release = await lockfile.lock(activeFile, { realpath: false });
    try {
      const busyReport = await controller.runCleanup({
        reason: 'scheduled',
        force: false,
      });
      expect(
        busyReport.categories.find((c) => c.category === 'updates'),
      ).toMatchObject({
        skipped: true,
        skipReason: 'managed_updates_busy',
      });
      expect(
        fs.existsSync(
          daemonHousekeepingMarkerPath(path.join(rootDir, 'workspace')),
        ),
      ).toBe(false);
    } finally {
      await release();
    }

    // Regular file where debug directory is expected -> non-ENOENT root scan error.
    const debugRoot = Storage.getGlobalDebugDir();
    fs.rmSync(debugRoot, { recursive: true, force: true });
    fs.writeFileSync(debugRoot, 'not-a-directory');
    const debugErrReport = await controller.runCleanup({
      reason: 'scheduled',
      force: false,
    });
    expect(
      debugErrReport.categories.find((c) => c.category === 'debug-logs'),
    ).toMatchObject({
      errors: 1,
      skipped: true,
      skipReason: 'enumeration_incomplete',
    });
    expect(
      fs.existsSync(
        daemonHousekeepingMarkerPath(path.join(rootDir, 'workspace')),
      ),
    ).toBe(false);
  });

  it.each(['draining', 'transitioning', 'blocked'] as const)(
    'skips session-scoped sweeps when any workspace entry is %s (R3-1, R5-3)',
    async (state) => {
      const wsSecondary = path.join(rootDir, 'ws-secondary');
      fs.mkdirSync(wsSecondary, { recursive: true });
      const activeArtifacts = seedOldSession(UUID_ACTIVE);
      const registry = {
        list: () => [],
        listAll: () => [],
        listAllEntries: () => [
          { workspaceId: 'b', workspaceCwd: wsSecondary, state },
        ],
      } as unknown as WorkspaceRegistry;
      const wsPrimary = path.join(rootDir, 'workspace');
      const blockedController = createDaemonHousekeepingController({
        primaryWorkspace: wsPrimary,
        workspaceRegistry: registry,
        isPrimaryWorkspaceTrusted: () => true,
        readSettings: () => defaultSettings(),
        now: () => nowMs,
      });

      const report = await blockedController.runCleanup({
        reason: 'scheduled',
        force: false,
      });
      for (const category of ['file-history', 'debug-logs', 'subagents']) {
        expect(
          report.categories.find((c) => c.category === category),
        ).toMatchObject({
          skipped: true,
          skipReason: 'session_enumeration_unavailable',
        });
      }
      expect(fs.existsSync(activeArtifacts.fh)).toBe(true);
      expect(fs.existsSync(activeArtifacts.log)).toBe(true);
      expect(fs.existsSync(daemonHousekeepingMarkerPath(wsPrimary))).toBe(
        false,
      );
      await blockedController.stop();
    },
  );

  it('reclaims dead sibling runtime-base registrations once their locks drain and keeps dryRun read-only', async () => {
    const deadSiblingBase = path.join(rootDir, 'dead-sibling-runtime');
    fs.mkdirSync(deadSiblingBase, { recursive: true });
    const regDir = daemonRuntimeBaseRegistryDir();
    fs.mkdirSync(regDir, { recursive: true });

    const ownNs = readPidNamespaceId();
    const ownStart = readProcStartToken(process.pid);
    const ownBoot = ownStart ? ownStart.split(':', 1)[0] : null;
    const deadRegFile = path.join(regDir, '99999992-0123456789abcdef.json');
    fs.writeFileSync(
      deadRegFile,
      JSON.stringify({
        v: 1,
        pid: 99999992,
        pidNs: ownNs,
        procStart: ownBoot ? `${ownBoot}:1` : null,
        runtimeBaseDirs: [deadSiblingBase],
      }),
    );

    // 1. Orphan child still holds a live lock in deadSiblingBase -> protect file-history and keep registration.
    const orphanSid = '98989898-9898-4989-8989-989898989898';
    const orphanArtifacts = seedOldSession(orphanSid);
    const orphanLock = writeActiveSessionWriterLock(
      deadSiblingBase,
      orphanSid,
      process.pid,
    );
    await controller.runCleanup({ categories: ['file-history'] });
    expect(fs.existsSync(orphanArtifacts.fh)).toBe(true);
    expect(fs.existsSync(deadRegFile)).toBe(true);

    // 2. Dry-run preview must not unlink the dead registration even after the lock disappears.
    fs.rmSync(orphanLock, { force: true });
    await controller.runCleanup({ dryRun: true, categories: ['file-history'] });
    expect(fs.existsSync(deadRegFile)).toBe(true);

    // 3. Real pass sees 0 live locks under deadSiblingBase and reclaims the dead registration file.
    await controller.runCleanup({ categories: ['file-history'] });
    expect(fs.existsSync(deadRegFile)).toBe(false);
    expect(fs.existsSync(orphanArtifacts.fh)).toBe(false);
  });

  it('withholds the throttle marker when a category throws an unexpected error', async () => {
    const throwingController = createDaemonHousekeepingController({
      primaryWorkspace: path.join(rootDir, 'workspace'),
      workspaceRegistry: {
        list: () => [],
        listAll: () => [],
      } as unknown as WorkspaceRegistry,
      isPrimaryWorkspaceTrusted: () => true,
      readSettings: () => defaultSettings(),
      now: () => nowMs,
    });
    const fakeCategory = 'nonexistent-category' as unknown as 'agent-worktrees';
    const report = await throwingController.runCleanup({
      categories: [
        'empty-projects',
        'file-history',
        'debug-logs',
        'subagents',
        'tool-results',
        'updates',
        fakeCategory,
      ],
      reason: 'manual',
    });
    expect(report.categories[6]).toMatchObject({
      errors: 1,
      skipped: true,
      skipReason: 'category_failed',
    });
    expect(
      fs.existsSync(
        daemonHousekeepingMarkerPath(path.join(rootDir, 'workspace')),
      ),
    ).toBe(false);
    await throwingController.stop();
  });
});
