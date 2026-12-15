/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '@qwen-code/acp-bridge/bridgeTypes';
import {
  SessionIdCaseConflictError,
  SessionService,
} from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionArchivingError } from '@qwen-code/acp-bridge/bridgeErrors';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import { computeSessionListBodyEtag } from '../server/session-list-etag.js';
import type { PersistedSessionListFreshVersion } from '../server/persisted-session-list-cache.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  StandaloneSessionService,
  type StandaloneSessionServiceOptions,
} from './standalone-session-service.js';

const { listPage, versions, freshVersions, clearEpoch, isRetirementFenced } =
  vi.hoisted(() => ({
    listPage: vi.fn(),
    versions: vi.fn<
      (...args: unknown[]) => PersistedSessionListFreshVersion | undefined
    >(() => undefined),
    freshVersions: vi.fn<
      (
        ...args: unknown[]
      ) => Promise<PersistedSessionListFreshVersion | undefined>
    >(async () => undefined),
    clearEpoch: vi.fn(() => 0),
    isRetirementFenced: vi.fn((_bridge: unknown, _id: string) => false),
  }));

vi.mock('../server/session-list.js', () => ({
  listWorkspaceSessionsForResponse: listPage,
  getPersistedSessionListCacheVersions: versions,
  getSessionListCacheClearEpoch: clearEpoch,
  peekFreshPersistedSessionListVersions: freshVersions,
  isBridgeSessionRetirementFenced: isRetirementFenced,
}));

const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const workspaceCwd = '/conversations';
let observedArchiveDirectory: string | undefined;

function summary(id = sessionId, isArchived = false): BridgeSessionSummary {
  return {
    sessionId: id,
    workspaceCwd,
    createdAt: '2026-08-24T00:00:00.000Z',
    sourceType: 'standalone',
    clientCount: 0,
    hasActivePrompt: false,
    isArchived,
  };
}

function createHarness(pageItems = [summary()]) {
  let page = pageItems;
  let live: readonly BridgeSessionSummary[] = [];
  let journalIds: string[] = [];
  let revision = { active: 1, archived: 2 };
  let sidecarRevision = { active: 1, archived: 1 };
  const bridge = {
    listWorkspaceSessions: vi.fn(() => live),
    markSessionCatalogChanged: vi.fn(),
  } as unknown as AcpSessionBridge;
  const runtime = {
    workspaceCwd,
    sessionRuntimeBaseDir: '/standalone-list-perf-runtime',
    primary: false,
    trusted: true,
    bridge,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: process.env,
    },
  } as unknown as WorkspaceRuntime;
  const readVersions = (scope: unknown): PersistedSessionListFreshVersion => {
    const archiveState = (scope as { archiveState: 'active' | 'archived' })
      .archiveState;
    return {
      contentVersion: revision[archiveState],
      sidecarVersion: sidecarRevision[archiveState],
      hasHealthyWatcher: true,
      recordedAt: Date.now(),
    };
  };
  listPage.mockImplementation(
    async (
      _bridge: unknown,
      _cwd: unknown,
      options: { archiveState?: 'active' | 'archived' },
      observers: {
        onLiveSessionsObserved?: (
          sessions: readonly BridgeSessionSummary[],
        ) => void;
        onCatalogVersionsObserved: (value: {
          contentVersion: number;
          sidecarVersion: number;
        }) => void;
      },
    ) => {
      if (options.archiveState !== 'archived') {
        observers.onLiveSessionsObserved?.(
          bridge.listWorkspaceSessions(workspaceCwd),
        );
      }
      observers.onCatalogVersionsObserved({
        contentVersion: revision[options.archiveState ?? 'active'],
        sidecarVersion: sidecarRevision[options.archiveState ?? 'active'],
      });
      return { sessions: page };
    },
  );
  versions.mockImplementation(readVersions);
  freshVersions.mockImplementation(async (scope) => {
    if (
      (scope as { archiveState: string }).archiveState === 'archived' &&
      observedArchiveDirectory !== undefined
    ) {
      try {
        if (!(await fs.stat(observedArchiveDirectory)).isDirectory()) {
          return undefined;
        }
      } catch {
        return undefined;
      }
    }
    return readVersions(scope);
  });
  const deletionJournal = {
    listSessionIds: vi.fn(async (limit = 32) =>
      [...journalIds].sort().slice(0, Math.max(0, limit)),
    ),
    hasRecord: vi.fn(async (id: string) => journalIds.includes(id)),
  };
  const daemonLog = {
    warn: vi.fn(),
  };
  const options: StandaloneSessionServiceOptions = {
    daemonLog,
    ensureRuntime: vi.fn(async () => runtime),
    assertRuntimeCurrent: vi.fn(),
    quarantineRuntime: vi.fn(),
    runRuntimeActivity: async (_runtime, operation) => operation(),
    workspace: {
      assertExactRoot: vi.fn(async () => ({
        configuredRoot: workspaceCwd,
        canonicalRoot: workspaceCwd,
        device: 1,
        inode: 1,
        inodeVerifiable: true,
      })),
    } as unknown as StandaloneSessionServiceOptions['workspace'],
    deletionJournal:
      deletionJournal as unknown as StandaloneSessionServiceOptions['deletionJournal'],
    lifecycle: new SessionArchiveCoordinator(),
    requestedSessionIdAdmission:
      {} as unknown as StandaloneSessionServiceOptions['requestedSessionIdAdmission'],
    hasForeignSessionOwner: vi.fn(async () => false),
    invalidateSessionListCache: vi.fn(),
  };
  return {
    service: new StandaloneSessionService(options),
    runtime,
    bridge,
    revision,
    deletionJournal,
    daemonLog,
    setPage: (items: BridgeSessionSummary[]) => {
      page = items;
    },
    setLive: (items: readonly BridgeSessionSummary[]) => {
      live = items;
    },
    setJournal: (items: string[]) => {
      journalIds = items;
    },
    setRevision: (active: number, archived: number) => {
      revision = { active, archived };
    },
    setSidecarRevision: (active: number, archived: number) => {
      sidecarRevision = { active, archived };
    },
  };
}

function mockDurableCandidates(): void {
  vi.spyOn(
    SessionService.prototype,
    'findSessionIdIgnoringCase',
  ).mockImplementation(async (candidate) => candidate);
  vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
    'active',
  );
  vi.spyOn(
    SessionService.prototype,
    'readCreationMetadataIfReadable',
  ).mockResolvedValue({ sourceType: 'standalone' });
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.lstat(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function createFileFixture() {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), 'standalone-list-perf-'),
  );
  const activeDirectory = path.join(directory, 'chats');
  const archivedDirectory = path.join(activeDirectory, 'archive');
  observedArchiveDirectory = archivedDirectory;
  await fs.mkdir(activeDirectory, { recursive: true });
  const activeFile = path.join(activeDirectory, `${sessionId}.jsonl`);
  const archivedFile = path.join(archivedDirectory, `${sessionId}.jsonl`);
  await fs.writeFile(activeFile, '{}\n');
  vi.spyOn(
    SessionService.prototype,
    'getChatsDirForArchiveState',
  ).mockImplementation((state) =>
    state === 'active' ? activeDirectory : archivedDirectory,
  );
  vi.spyOn(
    SessionService.prototype,
    'findSessionIdIgnoringCase',
  ).mockImplementation(async () => {
    for (const dir of [activeDirectory, archivedDirectory]) {
      const filenames = await fs.readdir(dir).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      });
      for (const filename of filenames) {
        const candidate = filename.slice(0, -'.jsonl'.length);
        if (
          filename.toLowerCase() === `${sessionId}.jsonl`.toLowerCase() &&
          candidate !== sessionId
        ) {
          throw new SessionIdCaseConflictError(sessionId, candidate);
        }
      }
    }
    return (await exists(activeFile)) || (await exists(archivedFile))
      ? sessionId
      : undefined;
  });
  vi.spyOn(SessionService.prototype, 'getSessionLocation').mockImplementation(
    async () => {
      const active = await exists(activeFile);
      const archived = await exists(archivedFile);
      if (active && archived) return 'conflict';
      if (active) return 'active';
      if (archived) return 'archived';
      return undefined;
    },
  );
  vi.spyOn(
    SessionService.prototype,
    'readCreationMetadataIfReadable',
  ).mockResolvedValue({ sourceType: 'standalone' });
  return {
    directory,
    activeDirectory,
    archivedDirectory,
    activeFile,
    archivedFile,
  };
}

async function removeFixture(fixture: { directory: string }): Promise<void> {
  await fs.rm(fixture.directory, { recursive: true, force: true });
}

afterEach(() => {
  observedArchiveDirectory = undefined;
  isRetirementFenced.mockReset();
  isRetirementFenced.mockReturnValue(false);
  vi.restoreAllMocks();
});

describe('standalone list performance', () => {
  it('bounds concurrency while retaining original order and error behavior', async () => {
    const ids = Array.from(
      { length: 12 },
      (_, index) =>
        `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`,
    );
    const harness = createHarness(ids.map((id) => summary(id)));
    mockDurableCandidates();
    const gates = new Map<string, () => void>();
    const completed: string[] = [];
    let started = 0;
    let peak = 0;
    harness.deletionJournal.hasRecord.mockImplementation(
      (id) =>
        new Promise<boolean>((resolve) => {
          started += 1;
          peak = Math.max(peak, gates.size + 1);
          gates.set(id, () => {
            completed.push(id);
            gates.delete(id);
            resolve(false);
          });
        }),
    );

    const listing = harness.service.list();
    await vi.waitFor(() => expect(started).toBe(8));
    for (const id of [...ids.slice(0, 8)].reverse()) {
      const nextStarted = Math.min(started + 1, ids.length);
      gates.get(id)!();
      await vi.waitFor(() => expect(started).toBe(nextStarted));
    }
    for (const id of [...ids.slice(8)].reverse()) gates.get(id)!();

    await expect(listing).resolves.toMatchObject({
      sessions: ids.map((id) => expect.objectContaining({ sessionId: id })),
    });
    expect(peak).toBe(8);
    expect(completed).toEqual([
      ...ids.slice(0, 8).reverse(),
      ...ids.slice(8).reverse(),
    ]);
    const failure = new Error('durable failure');
    harness.deletionJournal.hasRecord.mockRejectedValue(failure);
    await expect(harness.service.list()).rejects.toBe(failure);
  });

  it('reuses durable metadata and skips full inspection on a fast 304', async () => {
    const fixture = await createFileFixture();
    try {
      await expect(fs.stat(fixture.archivedDirectory)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      const harness = createHarness();
      const lookup = vi.spyOn(
        SessionService.prototype,
        'findSessionIdIgnoringCase',
      );
      const first = await harness.service.listConditional({}, 'W/"miss"');
      expect(first.etag).toBe(
        computeSessionListBodyEtag(JSON.stringify(first.result)),
      );
      expect(first.result?.sessions).toHaveLength(1);
      const lookupCalls = lookup.mock.calls.length;
      expect(lookupCalls).toBeGreaterThan(0);

      expect(
        (await harness.service.listConditional({}, first.etag)).result,
      ).toBeUndefined();
      expect(lookup).toHaveBeenCalledTimes(lookupCalls);
      expect((await harness.service.list()).sessions).toHaveLength(1);
      expect(lookup).toHaveBeenCalledTimes(lookupCalls);
    } finally {
      await removeFixture(fixture);
    }
  });

  it('does not arm an active response without its live observation', async () => {
    const fixture = await createFileFixture();
    try {
      const harness = createHarness();
      const list = listPage.getMockImplementation()!;
      listPage.mockImplementation(async (...args: unknown[]) =>
        list(args[0], args[1], args[2], {
          ...(args[3] as object),
          onLiveSessionsObserved: undefined,
        }),
      );
      versions.mockClear();
      freshVersions.mockClear();
      listPage.mockClear();
      const first = await harness.service.listConditional({}, 'W/"miss"');
      expect(versions).not.toHaveBeenCalled();
      expect(freshVersions).not.toHaveBeenCalled();
      expect(listPage).toHaveBeenCalledTimes(1);
      expect(
        (await harness.service.listConditional({}, first.etag)).result,
      ).toBeDefined();
    } finally {
      await removeFixture(fixture);
    }
  });

  it('primes an absent reverse archive snapshot before issuing a fast 304', async () => {
    const fixture = await createFileFixture();
    try {
      await fs.mkdir(fixture.archivedDirectory);
      const harness = createHarness();
      let primed = false;
      const list = listPage.getMockImplementation()!;
      listPage.mockImplementation(async (...args: unknown[]) => {
        if (
          (args[2] as { archiveState?: string }).archiveState === 'archived'
        ) {
          primed = true;
        }
        return list(...args);
      });
      freshVersions.mockImplementation(async (scope) => {
        const state = (scope as { archiveState: 'active' | 'archived' })
          .archiveState;
        if (state === 'archived' && !primed) return undefined;
        return {
          contentVersion: state === 'active' ? 1 : 2,
          sidecarVersion: 1,
          hasHealthyWatcher: true,
          recordedAt: Date.now(),
        };
      });

      const first = await harness.service.listConditional({}, 'W/"miss"');
      expect(primed).toBe(true);
      expect(listPage).toHaveBeenCalledTimes(2);
      expect(
        (await harness.service.listConditional({}, first.etag)).result,
      ).toBeUndefined();
      expect(listPage).toHaveBeenCalledTimes(2);
    } finally {
      await removeFixture(fixture);
    }
  });

  it.each(['mtime', 'replace', 'archive', 'delete', 'case-conflict'] as const)(
    'rebuilds after a durable %s change',
    async (mutation) => {
      const fixture = await createFileFixture();
      try {
        const harness = createHarness();
        const lookup = vi.spyOn(
          SessionService.prototype,
          'findSessionIdIgnoringCase',
        );
        const first = await harness.service.listConditional({}, 'W/"miss"');
        const lookupCalls = lookup.mock.calls.length;
        if (mutation === 'mtime') {
          const future = new Date(Date.now() + 60_000);
          await fs.utimes(fixture.activeFile, future, future);
        } else if (mutation === 'replace') {
          const replacement = `${fixture.activeFile}.replacement`;
          await fs.writeFile(replacement, '{"replacement":true}\n');
          await fs.rename(replacement, fixture.activeFile);
        } else if (mutation === 'archive') {
          await fs.mkdir(fixture.archivedDirectory);
          await fs.rename(fixture.activeFile, fixture.archivedFile);
        } else if (mutation === 'delete') {
          await fs.unlink(fixture.activeFile);
        } else {
          const originalReaddir = fs.readdir.bind(fs);
          vi.spyOn(fs, 'readdir').mockImplementation((async (
            dir: unknown,
            ...args: unknown[]
          ) => {
            if (dir === fixture.activeDirectory) {
              return [`${sessionId}.jsonl`, `${sessionId.toUpperCase()}.jsonl`];
            }
            return (originalReaddir as (...a: unknown[]) => Promise<unknown>)(
              dir,
              ...args,
            );
          }) as unknown as typeof fs.readdir);
        }

        const changed = await harness.service.listConditional({}, first.etag);
        expect(changed.result?.sessions).toHaveLength(
          ['archive', 'delete', 'case-conflict'].includes(mutation) ? 0 : 1,
        );
        expect(lookup).toHaveBeenCalledTimes(lookupCalls + 1);
      } finally {
        await removeFixture(fixture);
      }
    },
  );

  it('invalidates revalidation on journal, live and reverse-scope changes', async () => {
    const fixture = await createFileFixture();
    try {
      const harness = createHarness();
      const first = await harness.service.listConditional({}, 'W/"miss"');
      harness.setJournal([sessionId]);
      const deleted = await harness.service.listConditional({}, first.etag);
      expect(deleted.result?.sessions).toEqual([]);
      harness.setJournal([]);
      const restored = await harness.service.listConditional({}, deleted.etag);
      expect(restored.result?.sessions).toHaveLength(1);
      expect(restored.etag).toBe(first.etag);
      expect(
        (await harness.service.listConditional({}, restored.etag)).result,
      ).toBeUndefined();

      harness.setLive([summary()]);
      const liveChanged = await harness.service.listConditional({}, first.etag);
      expect(liveChanged.result).toBeDefined();
      expect(
        (await harness.service.listConditional({}, liveChanged.etag)).result,
      ).toBeUndefined();

      await fs.mkdir(fixture.archivedDirectory);
      harness.setRevision(1, 3);
      const revChanged = await harness.service.listConditional(
        {},
        liveChanged.etag,
      );
      expect(revChanged.result).toBeDefined();
      expect(
        (await harness.service.listConditional({}, revChanged.etag)).result,
      ).toBeUndefined();

      isRetirementFenced.mockReturnValue(true);
      expect(
        (await harness.service.listConditional({}, revChanged.etag)).result,
      ).toBeDefined();
    } finally {
      await removeFixture(fixture);
    }
  });

  it('keeps archive query validators independent and uses the requested scope', async () => {
    const fixture = await createFileFixture();
    try {
      await fs.mkdir(fixture.archivedDirectory);
      await fs.rename(fixture.activeFile, fixture.archivedFile);
      const harness = createHarness([summary(sessionId, true)]);
      const archived = await harness.service.listConditional(
        { archiveState: 'archived' },
        'W/"miss"',
      );
      expect(archived.result?.sessions).toHaveLength(1);
      expect(
        (
          await harness.service.listConditional(
            { archiveState: 'archived' },
            archived.etag,
          )
        ).result,
      ).toBeUndefined();
      expect(harness.bridge.listWorkspaceSessions).not.toHaveBeenCalled();
      harness.setPage([summary()]);
      expect(
        (await harness.service.listConditional({}, archived.etag)).result
          ?.sessions,
      ).toEqual([]);
    } finally {
      await removeFixture(fixture);
    }
  });

  it.each(['foreign', 'child'] as const)(
    'does not tie a permanent 304 to a %s durable record',
    async (kind) => {
      const fixture = await createFileFixture();
      try {
        vi.spyOn(
          SessionService.prototype,
          'readCreationMetadataIfReadable',
        ).mockResolvedValue(
          kind === 'foreign'
            ? { sourceType: 'live' }
            : {
                sourceType: 'standalone',
                parentSessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              },
        );
        const harness = createHarness();
        const first = await harness.service.listConditional({}, 'W/"miss"');
        expect(first.result?.sessions).toEqual([]);
        expect(
          (await harness.service.listConditional({}, first.etag)).result,
        ).toBeDefined();
        expect(listPage).toHaveBeenCalledTimes(2);
      } finally {
        await removeFixture(fixture);
      }
    },
  );

  it.each(['worktree', 'branch', 'sourceId', 'parentSessionId'] as const)(
    'does not arm when a fixture-backed raw page row carries %s metadata',
    async (predicate) => {
      const fixture = await createFileFixture();
      try {
        const excludedRow = {
          ...summary(sessionId),
          ...(predicate === 'worktree' ? { worktree: {} } : {}),
          ...(predicate === 'branch' ? { branch: 'main' } : {}),
          ...(predicate === 'sourceId' ? { sourceId: 'channel-source' } : {}),
          ...(predicate === 'parentSessionId'
            ? { parentSessionId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' }
            : {}),
        } as unknown as BridgeSessionSummary;
        const harness = createHarness([excludedRow]);
        const first = await harness.service.listConditional({}, 'W/"miss"');
        expect(first.result?.sessions).toEqual([]);
        const second = await harness.service.listConditional({}, first.etag);
        expect(second.result).toBeDefined();
        expect(second.result?.sessions).toEqual([]);
      } finally {
        await removeFixture(fixture);
      }
    },
  );

  it('drops and does not arm on a raw page row whose session id is malformed', async () => {
    const fixture = await createFileFixture();
    try {
      const malformedRow = {
        ...summary(sessionId),
        sessionId: 'not-a-session-id',
      } as unknown as BridgeSessionSummary;
      const harness = createHarness([malformedRow, summary()]);
      const first = await harness.service.listConditional({}, 'W/"miss"');
      expect(first.result?.sessions.map((s) => s.sessionId)).toEqual([
        sessionId,
      ]);
      expect(harness.deletionJournal.hasRecord).toHaveBeenCalledTimes(1);
      expect(harness.deletionJournal.hasRecord).toHaveBeenCalledWith(sessionId);
      const second = await harness.service.listConditional({}, first.etag);
      expect(second.result).toBeDefined();
    } finally {
      await removeFixture(fixture);
    }
  });

  it('degrades to a full unarmed list when the deletion journal cannot be read', async () => {
    const fixture = await createFileFixture();
    try {
      const harness = createHarness();
      const armed = await harness.service.listConditional({}, 'W/"miss"');
      expect(
        (await harness.service.listConditional({}, armed.etag)).result,
      ).toBeUndefined();

      harness.deletionJournal.listSessionIds.mockRejectedValue(
        new Error('journal unreadable'),
      );
      let now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      const degraded = await harness.service.listConditional({}, armed.etag);
      expect(degraded.result?.sessions).toHaveLength(1);
      const again = await harness.service.listConditional({}, degraded.etag);
      expect(again.result?.sessions).toHaveLength(1);
      expect(harness.daemonLog.warn).toHaveBeenCalledTimes(1);
      expect(harness.daemonLog.warn).toHaveBeenCalledWith(
        expect.stringContaining('journal degraded'),
        expect.objectContaining({
          route: 'GET /standalone/sessions',
          stage: 'journal',
          workspace: workspaceCwd,
          error: 'journal unreadable',
        }),
      );

      now += 59_999;
      expect(
        (await harness.service.listConditional({}, degraded.etag)).result
          ?.sessions,
      ).toHaveLength(1);
      expect(harness.daemonLog.warn).toHaveBeenCalledTimes(1);

      now += 1;
      const afterInterval = await harness.service.listConditional(
        {},
        degraded.etag,
      );
      expect(afterInterval.result?.sessions).toHaveLength(1);
      expect(harness.daemonLog.warn).toHaveBeenCalledTimes(2);
    } finally {
      await removeFixture(fixture);
    }
  });

  it('logs rate-limited warnings on conditional check and record failures without masking aborts', async () => {
    const fixture = await createFileFixture();
    try {
      const harness = createHarness();
      const armed = await harness.service.listConditional({}, 'W/"miss"');
      expect(
        (await harness.service.listConditional({}, armed.etag)).result,
      ).toBeUndefined();

      let now = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);

      const originalFreshVersions = freshVersions.getMockImplementation()!;
      freshVersions.mockRejectedValueOnce(new Error('fresh versions boom'));
      const checkDegraded = await harness.service.listConditional(
        {},
        armed.etag,
      );
      expect(checkDegraded.result?.sessions).toHaveLength(1);
      expect(harness.daemonLog.warn).toHaveBeenCalledTimes(1);
      expect(harness.daemonLog.warn).toHaveBeenLastCalledWith(
        expect.stringContaining('check degraded'),
        expect.objectContaining({
          route: 'GET /standalone/sessions',
          stage: 'check',
          error: 'fresh versions boom',
        }),
      );

      // Live summary fetch errors inside checkConditionalList also surface through the check degradation log.
      now += 60_000;
      (
        harness.bridge.listWorkspaceSessions as ReturnType<typeof vi.fn>
      ).mockImplementationOnce(() => {
        throw new Error('live snapshot boom');
      });
      const liveDegraded = await harness.service.listConditional(
        {},
        checkDegraded.etag,
      );
      expect(liveDegraded.result?.sessions).toHaveLength(1);
      expect(harness.daemonLog.warn).toHaveBeenCalledTimes(2);
      expect(harness.daemonLog.warn).toHaveBeenLastCalledWith(
        expect.stringContaining('check degraded'),
        expect.objectContaining({
          route: 'GET /standalone/sessions',
          stage: 'check',
          error: 'live snapshot boom',
        }),
      );

      // Record-path errors log under the record stage and fall back without arming.
      const originalVersions = versions.getMockImplementation()!;
      versions.mockImplementationOnce(() => {
        throw new Error('record versions boom');
      });
      const recordDegraded = await harness.service.listConditional(
        { cursor: 'record-boom' },
        'W/"miss"',
      );
      expect(recordDegraded.result?.sessions).toHaveLength(1);
      expect(harness.daemonLog.warn).toHaveBeenCalledTimes(3);
      expect(harness.daemonLog.warn).toHaveBeenLastCalledWith(
        expect.stringContaining('record degraded'),
        expect.objectContaining({
          route: 'GET /standalone/sessions',
          stage: 'record',
          error: 'record versions boom',
        }),
      );
      versions.mockImplementation(originalVersions);
      freshVersions.mockImplementation(originalFreshVersions);
      expect(
        (
          await harness.service.listConditional(
            { cursor: 'record-boom' },
            recordDegraded.etag,
          )
        ).result?.sessions,
      ).toHaveLength(1);

      // Aborted conditional checks and records rethrow without emitting degradation warnings.
      // Advance past the throttle window so an erroneous pre-abort warning would not be silenced.
      now += 60_000;
      harness.daemonLog.warn.mockClear();
      const checkController = new AbortController();
      freshVersions.mockImplementationOnce(async () => {
        checkController.abort(new DOMException('Check aborted', 'AbortError'));
        throw new Error('aborted during check');
      });
      await expect(
        harness.service.listConditional(
          { signal: checkController.signal },
          liveDegraded.etag,
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(harness.daemonLog.warn).not.toHaveBeenCalled();

      const recordController = new AbortController();
      versions.mockImplementationOnce(() => {
        recordController.abort(
          new DOMException('Record aborted', 'AbortError'),
        );
        throw new Error('aborted during record');
      });
      await expect(
        harness.service.listConditional(
          { cursor: 'record-abort', signal: recordController.signal },
          'W/"miss"',
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(harness.daemonLog.warn).not.toHaveBeenCalled();
    } finally {
      await removeFixture(fixture);
    }
  });

  it('does not rescan chats directories per candidate when the page-level directory snapshot is unavailable', async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), 'standalone-list-perf-nosnap-'),
    );
    const activeDirectory = path.join(directory, 'chats');
    const archivedDirectory = path.join(activeDirectory, 'archive');
    observedArchiveDirectory = archivedDirectory;
    const ids = Array.from(
      { length: 3 },
      (_, index) =>
        `bbbbbbbb-bbbb-4bbb-8bbb-${String(index).padStart(12, '0')}`,
    );
    try {
      await fs.mkdir(activeDirectory, { recursive: true });
      for (const id of ids) {
        await fs.writeFile(path.join(activeDirectory, `${id}.jsonl`), '{}\n');
      }
      vi.spyOn(
        SessionService.prototype,
        'getChatsDirForArchiveState',
      ).mockImplementation((state) =>
        state === 'active' ? activeDirectory : archivedDirectory,
      );
      const lookup = vi
        .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
        .mockImplementation(async (candidate) => candidate);
      vi.spyOn(
        SessionService.prototype,
        'getSessionLocation',
      ).mockResolvedValue('active');
      vi.spyOn(
        SessionService.prototype,
        'readCreationMetadataIfReadable',
      ).mockResolvedValue({ sourceType: 'standalone' });

      const harness = createHarness(ids.map((id) => summary(id)));
      expect((await harness.service.list()).sessions).toHaveLength(ids.length);
      expect(lookup).toHaveBeenCalledTimes(ids.length);

      const readdirSpy = vi
        .spyOn(fs, 'readdir')
        .mockRejectedValue(
          Object.assign(new Error('permission denied'), { code: 'EACCES' }),
        );
      lookup.mockClear();
      expect((await harness.service.list()).sessions).toHaveLength(ids.length);
      // Only the page-level snapshot probe runs; no per-candidate directory rescans.
      expect(readdirSpy).toHaveBeenCalledTimes(1);
      // Cached durable entries fail closed and re-validate when no snapshot is available.
      expect(lookup).toHaveBeenCalledTimes(ids.length);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('does not arm a conditional record when a page suppresses case conflicts', async () => {
    const harness = createHarness([
      summary(sessionId),
      summary(sessionId.toUpperCase()),
    ]);
    const first = await harness.service.listConditional({}, 'W/"miss"');
    expect(first.result?.sessions).toEqual([]);
    expect(
      (await harness.service.listConditional({}, first.etag)).result,
    ).toBeDefined();
    expect(listPage).toHaveBeenCalledTimes(2);
  });

  it('aborts concurrent workers without starting the remainder', async () => {
    const ids = Array.from(
      { length: 12 },
      (_, index) =>
        `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`,
    );
    const harness = createHarness(ids.map((id) => summary(id)));
    mockDurableCandidates();
    let started = 0;
    const controller = new AbortController();
    harness.deletionJournal.hasRecord.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          started += 1;
          controller.signal.addEventListener('abort', () => resolve(false), {
            once: true,
          });
        }),
    );
    const listing = harness.service.list({ signal: controller.signal });
    await vi.waitFor(() => expect(started).toBe(8));
    controller.abort(new DOMException('Request aborted', 'AbortError'));

    await expect(listing).rejects.toMatchObject({ name: 'AbortError' });
    expect(started).toBe(8);
  });

  it('scans present chats directories once per page and preserves untouched durable entries on sibling changes', async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), 'standalone-list-perf-multi-'),
    );
    const activeDirectory = path.join(directory, 'chats');
    const archivedDirectory = path.join(activeDirectory, 'archive');
    observedArchiveDirectory = archivedDirectory;
    const ids = Array.from(
      { length: 6 },
      (_, index) =>
        `cccccccc-cccc-4ccc-8ccc-${String(index).padStart(12, '0')}`,
    );
    try {
      await fs.mkdir(activeDirectory, { recursive: true });
      for (const id of ids) {
        await fs.writeFile(path.join(activeDirectory, `${id}.jsonl`), '{}\n');
      }
      vi.spyOn(
        SessionService.prototype,
        'getChatsDirForArchiveState',
      ).mockImplementation((state) =>
        state === 'active' ? activeDirectory : archivedDirectory,
      );
      const lookup = vi
        .spyOn(SessionService.prototype, 'findSessionIdIgnoringCase')
        .mockImplementation(async (candidate) => candidate);
      vi.spyOn(
        SessionService.prototype,
        'getSessionLocation',
      ).mockResolvedValue('active');
      vi.spyOn(
        SessionService.prototype,
        'readCreationMetadataIfReadable',
      ).mockResolvedValue({ sourceType: 'standalone' });

      const harness = createHarness(ids.map((id) => summary(id)));
      const first = await harness.service.listConditional({}, 'W/"miss"');
      expect(first.result?.sessions).toHaveLength(ids.length);
      expect(lookup).toHaveBeenCalledTimes(ids.length);

      const readdirSpy = vi.spyOn(fs, 'readdir');
      expect(
        (await harness.service.listConditional({}, first.etag)).result,
      ).toBeUndefined();
      expect(readdirSpy).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledTimes(ids.length);

      readdirSpy.mockClear();
      const targetFile = path.join(activeDirectory, `${ids[0]}.jsonl`);
      await fs.writeFile(
        path.join(activeDirectory, 'unrelated-sidecar.json'),
        '{}',
      );
      const future = new Date(Date.now() + 60_000);
      await fs.utimes(targetFile, future, future);

      const rebuilt = await harness.service.listConditional({}, first.etag);
      expect(rebuilt.result?.sessions).toHaveLength(ids.length);
      expect(readdirSpy).toHaveBeenCalledTimes(2);
      expect(lookup).toHaveBeenCalledTimes(ids.length + 1);
      expect(lookup).toHaveBeenLastCalledWith(ids[0]);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('invalidates a matching ETag when an external transcript appears without persisted version drift', async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), 'standalone-list-perf-external-create-'),
    );
    const activeDirectory = path.join(directory, 'chats');
    const archivedDirectory = path.join(activeDirectory, 'archive');
    observedArchiveDirectory = archivedDirectory;
    const newId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    try {
      await fs.mkdir(activeDirectory, { recursive: true });
      await fs.writeFile(
        path.join(activeDirectory, `${sessionId}.jsonl`),
        '{}\n',
      );
      vi.spyOn(
        SessionService.prototype,
        'getChatsDirForArchiveState',
      ).mockImplementation((state) =>
        state === 'active' ? activeDirectory : archivedDirectory,
      );
      vi.spyOn(
        SessionService.prototype,
        'findSessionIdIgnoringCase',
      ).mockImplementation(async (candidate) => candidate);
      vi.spyOn(
        SessionService.prototype,
        'getSessionLocation',
      ).mockResolvedValue('active');
      vi.spyOn(
        SessionService.prototype,
        'readCreationMetadataIfReadable',
      ).mockResolvedValue({ sourceType: 'standalone' });

      const harness = createHarness([summary()]);
      const first = await harness.service.listConditional({}, 'W/"miss"');
      expect(
        (await harness.service.listConditional({}, first.etag)).result,
      ).toBeUndefined();

      await fs.writeFile(path.join(activeDirectory, `${newId}.jsonl`), '{}\n');
      harness.setPage([summary(), summary(newId)]);
      const changed = await harness.service.listConditional({}, first.etag);
      expect(changed.result?.sessions.map((s) => s.sessionId)).toEqual([
        sessionId,
        newId,
      ]);
      expect(changed.etag).not.toBe(first.etag);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('invalidates when the selected persisted scope version drifts without directory changes', async () => {
    const fixture = await createFileFixture();
    try {
      const harness = createHarness();
      const first = await harness.service.listConditional({}, 'W/"miss"');
      expect(
        (await harness.service.listConditional({}, first.etag)).result,
      ).toBeUndefined();

      harness.setRevision(2, 2);
      const changed = await harness.service.listConditional({}, first.etag);
      expect(changed.result).toBeDefined();

      // A sidecar-only revision bump (contentVersion unchanged) must also invalidate.
      expect(
        (await harness.service.listConditional({}, changed.etag)).result,
      ).toBeUndefined();
      harness.setSidecarRevision(2, 1);
      const sidecarChanged = await harness.service.listConditional(
        {},
        changed.etag,
      );
      expect(sidecarChanged.result).toBeDefined();
    } finally {
      await removeFixture(fixture);
    }
  });

  it('does not tie a permanent 304 to a hardlinked transcript', async () => {
    const fixture = await createFileFixture();
    try {
      await fs.link(
        fixture.activeFile,
        path.join(fixture.activeDirectory, 'hardlinked-twin.jsonl'),
      );
      const harness = createHarness();
      const first = await harness.service.listConditional({}, 'W/"miss"');
      expect(first.result?.sessions).toHaveLength(1);
      expect(
        (await harness.service.listConditional({}, first.etag)).result,
      ).toBeDefined();
    } finally {
      await removeFixture(fixture);
    }
  });

  it('expires an unwatched conditional record after two seconds', async () => {
    const fixture = await createFileFixture();
    try {
      const harness = createHarness();
      freshVersions.mockImplementation(async (scope) => {
        const state = (scope as { archiveState: 'active' | 'archived' })
          .archiveState;
        if (state === 'archived') {
          try {
            await fs.stat(fixture.archivedDirectory);
          } catch {
            return undefined;
          }
        }
        return {
          contentVersion: state === 'active' ? 1 : 2,
          sidecarVersion: 1,
          hasHealthyWatcher: false,
          recordedAt: Date.now(),
        };
      });
      let now = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
      const first = await harness.service.listConditional({}, 'W/"miss"');
      expect(
        (await harness.service.listConditional({}, first.etag)).result,
      ).toBeUndefined();

      now += 2001;
      expect(
        (await harness.service.listConditional({}, first.etag)).result,
      ).toBeDefined();
      nowSpy.mockRestore();
    } finally {
      await removeFixture(fixture);
    }
  });

  it('blocks reverse archive priming when no watcher is healthy to arm an unwatched record', async () => {
    const fixture = await createFileFixture();
    try {
      await fs.mkdir(fixture.archivedDirectory);
      const harness = createHarness();
      freshVersions.mockImplementation(async (scope) => {
        const state = (scope as { archiveState: 'active' | 'archived' })
          .archiveState;
        return state === 'active'
          ? {
              contentVersion: 1,
              sidecarVersion: 1,
              hasHealthyWatcher: false,
              recordedAt: Date.now(),
            }
          : undefined;
      });
      const archivedListings: string[] = [];
      const list = listPage.getMockImplementation()!;
      listPage.mockImplementation(async (...args: unknown[]) => {
        const state = (args[2] as { archiveState?: string }).archiveState;
        if (state === 'archived') archivedListings.push(state);
        return list(...args);
      });

      const first = await harness.service.listConditional({}, 'W/"miss"');
      expect(first.result?.sessions).toHaveLength(1);
      expect(archivedListings).toHaveLength(0);
      expect(listPage).toHaveBeenCalledTimes(1);

      const second = await harness.service.listConditional({}, first.etag);
      expect(second.result).toBeDefined();
      expect(second.etag).toBe(first.etag);
      expect(archivedListings).toHaveLength(0);
      expect(listPage).toHaveBeenCalledTimes(2);

      // Control: an unconditional poll still lists only active.
      await harness.service.listConditional();
      expect(archivedListings).toHaveLength(0);
      expect(listPage).toHaveBeenCalledTimes(3);
    } finally {
      await removeFixture(fixture);
    }
  });

  it('disables unsafe memoization and bounds conditional records by LRU', async () => {
    const harness = createHarness([]);
    harness.setJournal(
      Array.from({ length: 101 }, (_, index) => `deletion-${index}`),
    );
    const unguarded = await harness.service.listConditional({}, 'W/"miss"');
    expect(harness.deletionJournal.listSessionIds).toHaveBeenCalledWith(101);
    expect(
      (await harness.service.listConditional({}, unguarded.etag)).result,
    ).toBeDefined();

    harness.setJournal([]);
    const tags: string[] = [];
    for (let index = 0; index < 32; index++) {
      tags.push(
        (
          await harness.service.listConditional(
            { cursor: `cursor-${index}` },
            'W/"miss"',
          )
        ).etag,
      );
    }
    expect(
      (await harness.service.listConditional({ cursor: 'cursor-0' }, tags[0]))
        .result,
    ).toBeUndefined();
    await harness.service.listConditional({ cursor: 'cursor-32' }, 'W/"miss"');
    expect(
      (await harness.service.listConditional({ cursor: 'cursor-1' }, tags[1]))
        .result,
    ).toBeDefined();
    expect(
      (await harness.service.listConditional({ cursor: 'cursor-0' }, tags[0]))
        .result,
    ).toBeUndefined();

    // At this point `cursor-1` miss above re-inserted `cursor-1` and evicted
    // `cursor-2`, so `cursor-3` is now the oldest existing entry. Refreshing
    // `cursor-3` on miss must promote it to MRU so `cursor-33` evicts `cursor-4`.
    const refreshed = await harness.service.listConditional(
      { cursor: 'cursor-3' },
      'W/"miss"',
    );
    await harness.service.listConditional({ cursor: 'cursor-33' }, 'W/"miss"');
    expect(
      (
        await harness.service.listConditional(
          { cursor: 'cursor-3' },
          refreshed.etag,
        )
      ).result,
    ).toBeUndefined();
    expect(
      (await harness.service.listConditional({ cursor: 'cursor-4' }, tags[4]))
        .result,
    ).toBeDefined();
  });

  it('does not arm when retirement fencing flips during a conditional build', async () => {
    const fixture = await createFileFixture();
    try {
      let fenced = true;
      isRetirementFenced.mockImplementation(() => fenced);
      const harness = createHarness();

      // Negative control: stable fence throughout the build arms normally.
      const stable = await harness.service.listConditional({}, 'W/"miss"');
      expect(
        (await harness.service.listConditional({}, stable.etag)).result,
      ).toBeUndefined();

      // Transient drift (true -> false during validation, then restored to true)
      // isolates the arm-time drift refusal from check-time fingerprint mismatch.
      harness.deletionJournal.hasRecord.mockImplementationOnce(async () => {
        fenced = false;
        return false;
      });
      const transientDrifted = await harness.service.listConditional(
        { cursor: 'drift-restored' },
        'W/"miss"',
      );
      expect(fenced).toBe(false);
      expect(transientDrifted.result?.sessions).toHaveLength(1);
      fenced = true;
      const afterRestore = await harness.service.listConditional(
        { cursor: 'drift-restored' },
        transientDrifted.etag,
      );
      expect(afterRestore.result?.sessions).toHaveLength(1);

      // Persistent drift (true -> false remaining false) also refuses to serve 304.
      harness.deletionJournal.hasRecord.mockImplementationOnce(async () => {
        fenced = false;
        return false;
      });
      const persistedDrifted = await harness.service.listConditional(
        { cursor: 'drift-persisted' },
        'W/"miss"',
      );
      expect(fenced).toBe(false);
      expect(persistedDrifted.result?.sessions).toHaveLength(1);
      const afterDrift = await harness.service.listConditional(
        { cursor: 'drift-persisted' },
        persistedDrifted.etag,
      );
      expect(afterDrift.result?.sessions).toHaveLength(1);
    } finally {
      await removeFixture(fixture);
    }
  });

  it('ignores hidden agent live rows when revalidating an active page', async () => {
    const fixture = await createFileFixture();
    try {
      const harness = createHarness();
      const agentRow = {
        ...summary('ffffffff-ffff-4fff-8fff-ffffffffffff'),
        sourceType: 'agent',
      } as unknown as BridgeSessionSummary;
      harness.setLive([agentRow]);
      const first = await harness.service.listConditional({}, 'W/"miss"');
      expect(
        (await harness.service.listConditional({}, first.etag)).result,
      ).toBeUndefined();
      harness.setLive([
        {
          ...agentRow,
          hasActivePrompt: true,
        } as unknown as BridgeSessionSummary,
      ]);
      expect(
        (await harness.service.listConditional({}, first.etag)).result,
      ).toBeUndefined();
    } finally {
      await removeFixture(fixture);
    }
  });

  it('does not prime the reverse archive scope for an unconditional list', async () => {
    const fixture = await createFileFixture();
    try {
      await fs.mkdir(fixture.archivedDirectory);
      const harness = createHarness();
      let primed = false;
      const list = listPage.getMockImplementation()!;
      listPage.mockImplementation(async (...args: unknown[]) => {
        if (
          (args[2] as { archiveState?: string }).archiveState === 'archived'
        ) {
          primed = true;
        }
        return list(...args);
      });
      freshVersions.mockImplementation(async (scope) => {
        const state = (scope as { archiveState: 'active' | 'archived' })
          .archiveState;
        if (state === 'archived' && !primed) return undefined;
        return {
          contentVersion: state === 'active' ? 1 : 2,
          sidecarVersion: 1,
          hasHealthyWatcher: true,
          recordedAt: Date.now(),
        };
      });

      const digest = vi.spyOn(
        harness.service as unknown as {
          fingerprintChatsDirectorySnapshots: (...args: unknown[]) => string;
        },
        'fingerprintChatsDirectorySnapshots',
      );
      const unconditional = await harness.service.listConditional();
      expect(primed).toBe(false);
      expect(listPage).toHaveBeenCalledTimes(1);
      expect(unconditional.result).toBeDefined();
      expect(harness.deletionJournal.listSessionIds).not.toHaveBeenCalled();
      expect(digest).not.toHaveBeenCalled();

      const conditional = await harness.service.listConditional({}, 'W/"miss"');
      expect(conditional.result).toBeDefined();
      expect(primed).toBe(true);
      expect(listPage).toHaveBeenCalledTimes(3);
      expect(
        (await harness.service.listConditional({}, conditional.etag)).result,
      ).toBeUndefined();
    } finally {
      await removeFixture(fixture);
    }
  });

  it('omits a candidate that rejects with SessionArchivingError instead of failing the page', async () => {
    const archivingId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const harness = createHarness([summary(), summary(archivingId)]);
    mockDurableCandidates();
    harness.deletionJournal.hasRecord.mockImplementation(async (id: string) => {
      if (id === archivingId) throw new SessionArchivingError(id);
      return false;
    });
    const result = await harness.service.list();
    expect(result.sessions.map((session) => session.sessionId)).toEqual([
      sessionId,
    ]);
  });

  it('revalidates the deletion journal a second time after durable fingerprints', async () => {
    const fixture = await createFileFixture();
    try {
      const harness = createHarness();
      const first = await harness.service.listConditional({}, 'W/"miss"');
      expect(
        (await harness.service.listConditional({}, first.etag)).result,
      ).toBeUndefined();

      const events: string[] = [];
      const fingerprintService = harness.service as unknown as {
        readStoredStandaloneFingerprint: (
          ...args: unknown[]
        ) => Promise<string | undefined>;
      };
      const originalFingerprint =
        fingerprintService.readStoredStandaloneFingerprint.bind(
          harness.service,
        );
      vi.spyOn(
        fingerprintService,
        'readStoredStandaloneFingerprint',
      ).mockImplementation(async (...args: unknown[]) => {
        events.push('fingerprint');
        return originalFingerprint(...args);
      });
      let reads = 0;
      harness.deletionJournal.listSessionIds.mockImplementation(async () => {
        reads += 1;
        events.push('journal');
        return reads === 2 ? [sessionId] : [];
      });
      const changed = await harness.service.listConditional({}, first.etag);
      expect(changed.result).toBeDefined();
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(events.slice(0, 3)).toEqual(['journal', 'fingerprint', 'journal']);
    } finally {
      await removeFixture(fixture);
    }
  });

  it('does not arm when the deletion journal changes inside one full request', async () => {
    const fixture = await createFileFixture();
    try {
      const harness = createHarness();
      let reads = 0;
      harness.deletionJournal.listSessionIds.mockImplementation(async () => {
        reads += 1;
        return reads === 1 ? [] : [sessionId];
      });
      const first = await harness.service.listConditional({}, 'W/"miss"');
      expect(first.result?.sessions).toHaveLength(1);
      const second = await harness.service.listConditional({}, first.etag);
      expect(second.result).toBeDefined();
    } finally {
      await removeFixture(fixture);
    }
  });

  it('bounds the durable cache at 512 entries across 513 cacheable sessions', async () => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), 'standalone-list-perf-lru-'),
    );
    const activeDirectory = path.join(directory, 'chats');
    const archivedDirectory = path.join(activeDirectory, 'archive');
    observedArchiveDirectory = archivedDirectory;
    const ids = Array.from(
      { length: 513 },
      (_, index) =>
        `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`,
    );
    try {
      await fs.mkdir(activeDirectory, { recursive: true });
      for (const id of ids) {
        await fs.writeFile(path.join(activeDirectory, `${id}.jsonl`), '{}\n');
      }
      vi.spyOn(
        SessionService.prototype,
        'getChatsDirForArchiveState',
      ).mockImplementation((state) =>
        state === 'active' ? activeDirectory : archivedDirectory,
      );
      vi.spyOn(
        SessionService.prototype,
        'findSessionIdIgnoringCase',
      ).mockImplementation(async (candidate) => candidate);
      vi.spyOn(
        SessionService.prototype,
        'getSessionLocation',
      ).mockResolvedValue('active');
      vi.spyOn(
        SessionService.prototype,
        'readCreationMetadataIfReadable',
      ).mockResolvedValue({ sourceType: 'standalone' });

      const harness = createHarness(ids.map((id) => summary(id)));
      const result = await harness.service.list();
      expect(result.sessions).toHaveLength(ids.length);
      const caches = (
        harness.service as unknown as {
          listCacheFor: (runtime: WorkspaceRuntime) => {
            durable: Map<string, unknown>;
          };
        }
      ).listCacheFor(harness.runtime);
      expect(caches.durable.size).toBe(512);
      const evictedIds = ids.filter((id) => !caches.durable.has(id));
      expect(evictedIds).toHaveLength(1);

      const [oldest, secondOldest] = [...caches.durable.keys()];
      const evicted = evictedIds[0]!;
      harness.setPage([summary(oldest)]);
      await harness.service.list();
      harness.setPage([summary(evicted)]);
      await harness.service.list();
      expect(caches.durable.size).toBe(512);
      expect(caches.durable.has(evicted)).toBe(true);
      expect(caches.durable.has(oldest)).toBe(true);
      expect(caches.durable.has(secondOldest)).toBe(false);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it.each(['truncated', 'liveMergeFailed'] as const)(
    'does not arm a conditional record when the full result is %s',
    async (flag) => {
      const fixture = await createFileFixture();
      try {
        const harness = createHarness();
        const list = listPage.getMockImplementation()!;
        listPage.mockImplementation(async (...args: unknown[]) => ({
          ...(await list(...args)),
          [flag]: true,
        }));
        const first = await harness.service.listConditional({}, 'W/"miss"');
        expect(
          (first.result as Record<string, unknown> | undefined)?.[flag],
        ).toBe(true);
        expect(
          (await harness.service.listConditional({}, first.etag)).result,
        ).toBeDefined();
      } finally {
        await removeFixture(fixture);
      }
    },
  );

  it.each([
    ['contentVersion', { contentVersion: 999, sidecarVersion: 1 }],
    ['sidecarVersion', { contentVersion: 1, sidecarVersion: 2 }],
  ] as const)(
    'does not arm when the cached persisted %s disagrees with the observed catalog version',
    async (_field, cachedVersion) => {
      const fixture = await createFileFixture();
      try {
        const harness = createHarness();
        versions.mockImplementation(() => ({
          ...cachedVersion,
          hasHealthyWatcher: true,
          recordedAt: Date.now(),
        }));
        const first = await harness.service.listConditional({}, 'W/"miss"');
        expect(
          (await harness.service.listConditional({}, first.etag)).result,
        ).toBeDefined();
      } finally {
        await removeFixture(fixture);
      }
    },
  );

  it('invalidates on a reverse-scope revision change when the archive directory already exists', async () => {
    const fixture = await createFileFixture();
    try {
      await fs.mkdir(fixture.archivedDirectory);
      const harness = createHarness();
      const first = await harness.service.listConditional({}, 'W/"miss"');
      expect(
        (await harness.service.listConditional({}, first.etag)).result,
      ).toBeUndefined();
      harness.setRevision(1, 3);
      const changed = await harness.service.listConditional({}, first.etag);
      expect(changed.result).toBeDefined();

      expect(
        (await harness.service.listConditional({}, changed.etag)).result,
      ).toBeUndefined();
      harness.setSidecarRevision(1, 2);
      const sidecarChanged = await harness.service.listConditional(
        {},
        changed.etag,
      );
      expect(sidecarChanged.result).toBeDefined();
    } finally {
      await removeFixture(fixture);
    }
  });
});
