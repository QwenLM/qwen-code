/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { DEFAULT_SESSION_BATCH_CONCURRENCY } from './bounded-batch.js';
import {
  archiveDaemonSessions,
  DaemonDrainingError,
  deleteDaemonSessions,
  SessionArchiveCoordinator,
  unarchiveDaemonSessions,
} from './session-archive.js';

function makeSessionId(index: number): string {
  return `550e8400-e29b-41d4-a716-${String(index + 1).padStart(12, '0')}`;
}

function writeSessionFile(
  workspaceDir: string,
  sessionId: string,
  state: 'active' | 'archived',
): void {
  const chatsDir = path.join(
    new Storage(workspaceDir).getProjectDir(),
    'chats',
  );
  const targetDir =
    state === 'archived' ? path.join(chatsDir, 'archive') : chatsDir;
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(
    path.join(targetDir, `${sessionId}.jsonl`),
    `${JSON.stringify({
      uuid: 'record-1',
      parentUuid: null,
      sessionId,
      timestamp: '2024-01-01T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'hello' }] },
      cwd: workspaceDir,
      version: '1.0.0',
    })}\n`,
  );
}

function sessionPath(
  workspaceDir: string,
  sessionId: string,
  state: 'active' | 'archived',
): string {
  const chatsDir = path.join(
    new Storage(workspaceDir).getProjectDir(),
    'chats',
  );
  return path.join(
    state === 'archived' ? path.join(chatsDir, 'archive') : chatsDir,
    `${sessionId}.jsonl`,
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

describe('session-archive bounded batch concurrency', () => {
  let runtimeDir: string;
  let workspaceDir: string;

  beforeEach(() => {
    runtimeDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-archive-concurrency-'),
    );
    workspaceDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-workspace-concurrency-'),
    );
    Storage.setRuntimeBaseDir(runtimeDir);
  });

  afterEach(() => {
    Storage.setRuntimeBaseDir(null);
    fs.rmSync(runtimeDir, { recursive: true, force: true });
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('bounds deleteDaemonSessions concurrency, preserves result order, and yields to the event loop', async () => {
    const sessionIds = Array.from({ length: 24 }, (_, index) =>
      makeSessionId(index),
    );
    const missingIds = new Set([sessionIds[5]!, sessionIds[17]!]);
    const failingIds = new Set([sessionIds[9]!, sessionIds[21]!]);

    for (const sessionId of sessionIds) {
      if (!missingIds.has(sessionId)) {
        writeSessionFile(workspaceDir, sessionId, 'active');
      }
    }

    let inFlight = 0;
    let maxInFlight = 0;
    let externalTicks = 0;
    let done = false;
    const tick = () => {
      if (done) return;
      externalTicks += 1;
      setImmediate(tick);
    };
    setImmediate(tick);

    let result: Awaited<ReturnType<typeof deleteDaemonSessions>>;
    try {
      result = await deleteDaemonSessions({
        sessionIds,
        service: new SessionService(workspaceDir),
        bridge: {
          closeSession: vi.fn(async (sessionId: string) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            try {
              const index = sessionIds.indexOf(sessionId);
              await delay((4 - (index % 4)) * 2);
              if (failingIds.has(sessionId)) {
                throw new Error(`close failed for ${sessionId}`);
              }
            } finally {
              inFlight -= 1;
            }
          }),
          deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
        },
        coordinator: new SessionArchiveCoordinator(),
      });
    } finally {
      done = true;
    }

    expect(inFlight).toBe(0);
    expect(maxInFlight).toBe(DEFAULT_SESSION_BATCH_CONCURRENCY);
    expect(externalTicks).toBeGreaterThanOrEqual(4);
    expect(result.removed).toEqual(
      sessionIds.filter((id) => !missingIds.has(id) && !failingIds.has(id)),
    );
    expect(result.notFound).toEqual(
      sessionIds.filter((id) => missingIds.has(id)),
    );
    expect(result.errors).toEqual(
      sessionIds
        .filter((id) => failingIds.has(id))
        .map((id) => ({ sessionId: id, error: `close failed for ${id}` })),
    );
    for (const sessionId of result.removed) {
      expect(
        fs.existsSync(sessionPath(workspaceDir, sessionId, 'active')),
      ).toBe(false);
    }
    for (const sessionId of failingIds) {
      expect(
        fs.existsSync(sessionPath(workspaceDir, sessionId, 'active')),
      ).toBe(true);
    }
  });

  it('bounds archiveDaemonSessions concurrency, preserves result order, and yields to the event loop', async () => {
    const sessionIds = Array.from({ length: 24 }, (_, index) =>
      makeSessionId(100 + index),
    );
    const alreadyArchivedIds = new Set([sessionIds[2]!, sessionIds[14]!]);
    const missingIds = new Set([sessionIds[7]!, sessionIds[19]!]);
    const failingIds = new Set([sessionIds[11]!, sessionIds[22]!]);

    for (const sessionId of sessionIds) {
      if (alreadyArchivedIds.has(sessionId)) {
        writeSessionFile(workspaceDir, sessionId, 'archived');
      } else if (!missingIds.has(sessionId)) {
        writeSessionFile(workspaceDir, sessionId, 'active');
      }
    }

    let inFlight = 0;
    let maxInFlight = 0;
    let externalTicks = 0;
    let done = false;
    const tick = () => {
      if (done) return;
      externalTicks += 1;
      setImmediate(tick);
    };
    setImmediate(tick);

    let result: Awaited<ReturnType<typeof archiveDaemonSessions>>;
    try {
      result = await archiveDaemonSessions({
        sessionIds,
        service: new SessionService(workspaceDir),
        bridge: {
          closeSession: vi.fn(async (sessionId: string) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            try {
              const index = sessionIds.indexOf(sessionId);
              await delay((4 - (index % 4)) * 2);
              if (failingIds.has(sessionId)) {
                throw new Error(`archive close failed for ${sessionId}`);
              }
            } finally {
              inFlight -= 1;
            }
          }),
        },
        coordinator: new SessionArchiveCoordinator(),
      });
    } finally {
      done = true;
    }

    expect(inFlight).toBe(0);
    expect(maxInFlight).toBe(DEFAULT_SESSION_BATCH_CONCURRENCY);
    expect(externalTicks).toBeGreaterThanOrEqual(4);
    expect(result.archived).toEqual(
      sessionIds.filter(
        (id) =>
          !alreadyArchivedIds.has(id) &&
          !missingIds.has(id) &&
          !failingIds.has(id),
      ),
    );
    expect(result.alreadyArchived).toEqual(
      sessionIds.filter((id) => alreadyArchivedIds.has(id)),
    );
    expect(result.notFound).toEqual(
      sessionIds.filter((id) => missingIds.has(id)),
    );
    expect(
      result.errors.map((entry) => ({
        sessionId: entry.sessionId,
        message:
          entry.error instanceof Error
            ? entry.error.message
            : String(entry.error),
      })),
    ).toEqual(
      sessionIds
        .filter((id) => failingIds.has(id))
        .map((id) => ({
          sessionId: id,
          message: `archive close failed for ${id}`,
        })),
    );
    for (const sessionId of result.archived) {
      expect(
        fs.existsSync(sessionPath(workspaceDir, sessionId, 'archived')),
      ).toBe(true);
      expect(
        fs.existsSync(sessionPath(workspaceDir, sessionId, 'active')),
      ).toBe(false);
    }
    for (const sessionId of failingIds) {
      expect(
        fs.existsSync(sessionPath(workspaceDir, sessionId, 'active')),
      ).toBe(true);
    }
  });

  it('bounds unarchiveDaemonSessions concurrency, preserves result order, and yields to the event loop', async () => {
    const sessionIds = Array.from({ length: 24 }, (_, index) =>
      makeSessionId(200 + index),
    );
    const alreadyActiveIds = new Set([sessionIds[3]!, sessionIds[15]!]);
    const missingIds = new Set([sessionIds[6]!, sessionIds[18]!]);
    const failingIds = new Set([sessionIds[10]!, sessionIds[20]!]);

    for (const sessionId of sessionIds) {
      if (alreadyActiveIds.has(sessionId)) {
        writeSessionFile(workspaceDir, sessionId, 'active');
      } else if (!missingIds.has(sessionId)) {
        writeSessionFile(workspaceDir, sessionId, 'archived');
      }
    }

    const service = new SessionService(workspaceDir);
    const originalGetLocation =
      service.getMaintainableSessionLocation.bind(service);
    let inFlight = 0;
    let maxInFlight = 0;
    let externalTicks = 0;
    let done = false;
    const tick = () => {
      if (done) return;
      externalTicks += 1;
      setImmediate(tick);
    };
    setImmediate(tick);

    vi.spyOn(service, 'getMaintainableSessionLocation').mockImplementation(
      async (sessionId: string) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          const index = sessionIds.indexOf(sessionId);
          await delay((4 - (index % 4)) * 2);
          if (failingIds.has(sessionId)) {
            throw new Error(`location failed for ${sessionId}`);
          }
          return await originalGetLocation(sessionId);
        } finally {
          inFlight -= 1;
        }
      },
    );

    let result: Awaited<ReturnType<typeof unarchiveDaemonSessions>>;
    try {
      result = await unarchiveDaemonSessions({
        sessionIds,
        service,
        coordinator: new SessionArchiveCoordinator(),
      });
    } finally {
      done = true;
    }

    expect(inFlight).toBe(0);
    expect(maxInFlight).toBe(DEFAULT_SESSION_BATCH_CONCURRENCY);
    expect(externalTicks).toBeGreaterThanOrEqual(4);
    expect(result.unarchived).toEqual(
      sessionIds.filter(
        (id) =>
          !alreadyActiveIds.has(id) &&
          !missingIds.has(id) &&
          !failingIds.has(id),
      ),
    );
    expect(result.alreadyActive).toEqual(
      sessionIds.filter((id) => alreadyActiveIds.has(id)),
    );
    expect(result.notFound).toEqual(
      sessionIds.filter((id) => missingIds.has(id)),
    );
    expect(
      result.errors.map((entry) => ({
        sessionId: entry.sessionId,
        message:
          entry.error instanceof Error
            ? entry.error.message
            : String(entry.error),
      })),
    ).toEqual(
      sessionIds
        .filter((id) => failingIds.has(id))
        .map((id) => ({
          sessionId: id,
          message: `location failed for ${id}`,
        })),
    );
    for (const sessionId of result.unarchived) {
      expect(
        fs.existsSync(sessionPath(workspaceDir, sessionId, 'active')),
      ).toBe(true);
      expect(
        fs.existsSync(sessionPath(workspaceDir, sessionId, 'archived')),
      ).toBe(false);
    }
    for (const sessionId of failingIds) {
      expect(
        fs.existsSync(sessionPath(workspaceDir, sessionId, 'archived')),
      ).toBe(true);
    }
  });

  it('stops launching queued delete items after DaemonDrainingError while draining in-flight work', async () => {
    const sessionIds = Array.from({ length: 20 }, (_, index) =>
      makeSessionId(300 + index),
    );
    for (const sessionId of sessionIds) {
      writeSessionFile(workspaceDir, sessionId, 'active');
    }
    const coordinator = new SessionArchiveCoordinator();
    const runExclusiveSpy = vi.spyOn(coordinator, 'runExclusiveMany');
    let sealed: Promise<void> | undefined;

    await expect(
      deleteDaemonSessions({
        sessionIds,
        service: new SessionService(workspaceDir),
        bridge: {
          closeSession: vi.fn(async (sessionId: string) => {
            if (sessionId === sessionIds[0] && !sealed) {
              sealed = coordinator.sealMaintenanceAndWait();
            }
          }),
          deleteSessionAttachments: vi.fn().mockResolvedValue(undefined),
        },
        coordinator,
      }),
    ).rejects.toThrow(DaemonDrainingError);

    expect(sealed).toBeDefined();
    await sealed;
    expect(runExclusiveSpy).toHaveBeenCalledTimes(
      DEFAULT_SESSION_BATCH_CONCURRENCY,
    );
    expect(
      fs.existsSync(sessionPath(workspaceDir, sessionIds[0]!, 'active')),
    ).toBe(false);
    for (const queuedId of sessionIds.slice(
      DEFAULT_SESSION_BATCH_CONCURRENCY,
    )) {
      expect(fs.existsSync(sessionPath(workspaceDir, queuedId, 'active'))).toBe(
        true,
      );
    }
  });

  it('stops launching queued archive items after DaemonDrainingError while draining in-flight work', async () => {
    const sessionIds = Array.from({ length: 20 }, (_, index) =>
      makeSessionId(400 + index),
    );
    for (const sessionId of sessionIds) {
      writeSessionFile(workspaceDir, sessionId, 'active');
    }
    const coordinator = new SessionArchiveCoordinator();
    const runExclusiveSpy = vi.spyOn(coordinator, 'runExclusiveMany');
    let sealed: Promise<void> | undefined;

    await expect(
      archiveDaemonSessions({
        sessionIds,
        service: new SessionService(workspaceDir),
        bridge: {
          closeSession: vi.fn(async (sessionId: string) => {
            if (sessionId === sessionIds[0] && !sealed) {
              sealed = coordinator.sealMaintenanceAndWait();
            }
          }),
        },
        coordinator,
      }),
    ).rejects.toThrow(DaemonDrainingError);

    expect(sealed).toBeDefined();
    await sealed;
    expect(runExclusiveSpy).toHaveBeenCalledTimes(
      DEFAULT_SESSION_BATCH_CONCURRENCY,
    );
    expect(
      fs.existsSync(sessionPath(workspaceDir, sessionIds[0]!, 'archived')),
    ).toBe(true);
    for (const queuedId of sessionIds.slice(
      DEFAULT_SESSION_BATCH_CONCURRENCY,
    )) {
      expect(fs.existsSync(sessionPath(workspaceDir, queuedId, 'active'))).toBe(
        true,
      );
    }
  });

  it('stops launching queued unarchive items after DaemonDrainingError while draining in-flight work', async () => {
    const sessionIds = Array.from({ length: 20 }, (_, index) =>
      makeSessionId(500 + index),
    );
    for (const sessionId of sessionIds) {
      writeSessionFile(workspaceDir, sessionId, 'archived');
    }
    const service = new SessionService(workspaceDir);
    const originalGetLocation =
      service.getMaintainableSessionLocation.bind(service);
    const coordinator = new SessionArchiveCoordinator();
    const runExclusiveSpy = vi.spyOn(coordinator, 'runExclusiveMany');
    let sealed: Promise<void> | undefined;

    vi.spyOn(service, 'getMaintainableSessionLocation').mockImplementation(
      (sessionId: string) => {
        if (sessionId === sessionIds[0] && !sealed) {
          sealed = coordinator.sealMaintenanceAndWait();
        }
        return originalGetLocation(sessionId);
      },
    );

    await expect(
      unarchiveDaemonSessions({
        sessionIds,
        service,
        coordinator,
      }),
    ).rejects.toThrow(DaemonDrainingError);

    expect(sealed).toBeDefined();
    await sealed;
    expect(runExclusiveSpy).toHaveBeenCalledTimes(
      DEFAULT_SESSION_BATCH_CONCURRENCY,
    );
    expect(
      fs.existsSync(sessionPath(workspaceDir, sessionIds[0]!, 'active')),
    ).toBe(true);
    for (const queuedId of sessionIds.slice(
      DEFAULT_SESSION_BATCH_CONCURRENCY,
    )) {
      expect(
        fs.existsSync(sessionPath(workspaceDir, queuedId, 'archived')),
      ).toBe(true);
    }
  });
});
