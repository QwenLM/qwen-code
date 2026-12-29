/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  type InboxAgentLearningSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createInboxObservationStore,
  InboxObservationError,
  resolveInboxObservationsFilePath,
  type InboxObservationInput,
  type InboxObservationScope,
} from './observation-store.js';

const NOW = 1_800_000_000_000;
const CASE_A = '40ad9f80-f74e-49e6-96b4-323860792837';
const CASE_B = '8b55a8f6-2f5c-44a4-94be-3d8cc3328e91';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  vi.stubEnv('QWEN_HOME', createTempDir('inbox-obs-qwen-home-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeScope(
  overrides: Partial<{
    active: boolean;
    learning: Partial<InboxAgentLearningSettings>;
    workspaces: string[];
  }> = {},
): InboxObservationScope {
  return {
    active: overrides.active ?? true,
    learning: {
      ...DEFAULT_INBOX_AGENT_LEARNING,
      enabled: true,
      ...overrides.learning,
    },
    allowedWorkspaceIds: new Set(overrides.workspaces ?? ['ws-a', 'ws-b']),
  };
}

function makeInput(
  overrides: Partial<InboxObservationInput> = {},
): InboxObservationInput {
  return {
    workspaceId: 'ws-a',
    caseId: CASE_A,
    caseRevision: 1,
    action: 'dispatch_playbook',
    playbookId: 'maintain_pr',
    prSignals: ['failingCi'],
    ...overrides,
  };
}

describe('observation-store', () => {
  it('derives observation file paths next to audit files', () => {
    expect(resolveInboxObservationsFilePath('/tmp/inbox.audit.json')).toBe(
      '/tmp/inbox.observations.json',
    );
    expect(resolveInboxObservationsFilePath('/tmp/inbox.log')).toBe(
      '/tmp/inbox.log.observations.json',
    );
  });

  it('persists with 0600 permissions, reloads across restarts, and enforces the strict whitelist', () => {
    const dir = createTempDir('inbox-obs-persist-');
    const file = join(dir, 'inbox.observations.json');
    let nowMs = NOW;
    const scope = makeScope();

    const store = createInboxObservationStore({
      file,
      readScope: () => scope,
      now: () => nowMs,
    });

    const dirtyInput = {
      ...makeInput({
        prSignals: ['failingCi', 'conflict', 'failingCi', 'NOT_A_SIGNAL'],
        usage: {
          configuredModel: 'qwen-flash',
          responseModel: 'qwen-flash-2026',
          inputTokens: 120,
          outputTokens: 35,
          cacheReadTokens: 40,
          cacheCreationTokens: 10,
          ...({
            reason: 'SECRET_REASON',
            thinking: 'SECRET_THINKING',
            cost: 0.42,
            effort: 'high',
          } as Record<string, unknown>),
        },
      }),
      reason: 'SECRET_REASON',
      expectedOutcome: 'SECRET_OUTCOME',
      sessionId: 'SECRET_SESSION_ID',
      apiKey: 'sk-secret-value',
    } as InboxObservationInput;

    store.record(dirtyInput);
    nowMs += 1_000;
    store.record(
      makeInput({
        workspaceId: 'ws-a',
        caseId: CASE_B,
        caseRevision: 2,
        action: 'defer',
        playbookId: undefined,
        prSignals: ['unresolvedThreads'],
        usage: {
          configuredModel: 'inbox-http:bad',
          responseModel: 'https://secret.example/v1',
          inputTokens: 10,
          cacheReadTokens: 8,
          cacheCreationTokens: 5,
        },
      }),
    );

    expect(existsSync(file)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }

    const rawDisk = readFileSync(file, 'utf8');
    expect(rawDisk).not.toMatch(
      /SECRET_|sk-secret|NOT_A_SIGNAL|expectedOutcome|thinking|cost|effort|inbox-http:|secret\.example/,
    );

    const reloaded = createInboxObservationStore({
      file,
      readScope: () => scope,
      now: () => nowMs,
    });

    const list = reloaded.listForWorkspace('ws-a');
    expect(list).toStrictEqual([
      {
        workspaceId: 'ws-a',
        caseId: CASE_A,
        caseRevision: 1,
        action: 'dispatch_playbook',
        playbookId: 'maintain_pr',
        prSignals: ['failingCi', 'conflict'],
        usage: {
          configuredModel: 'qwen-flash',
          responseModel: 'qwen-flash-2026',
          inputTokens: 120,
          outputTokens: 35,
          cacheReadTokens: 40,
          cacheCreationTokens: 10,
        },
        recordedAt: NOW,
      },
      {
        workspaceId: 'ws-a',
        caseId: CASE_B,
        caseRevision: 2,
        action: 'defer',
        prSignals: ['unresolvedThreads'],
        recordedAt: NOW + 1_000,
      },
    ]);
    expect(list[1]).not.toHaveProperty('usage');
    expect(list[1]).not.toHaveProperty('playbookId');

    list[0]!.prSignals.length = 0;
    list[0]!.usage!.inputTokens = 9999;
    expect(reloaded.listForWorkspace('ws-a')[0]!.usage!.inputTokens).toBe(120);
  });

  it('cleans up persisted files on startup and query when revoked, disabled, off, or expired', () => {
    const dir = createTempDir('inbox-obs-revoke-');
    const file = join(dir, 'inbox.observations.json');
    let nowMs = NOW;
    let scope = makeScope({
      workspaces: ['ws-a', 'ws-b'],
      learning: { retentionDays: 2, maxEpisodes: 10 },
    });

    const writer = createInboxObservationStore({
      file,
      readScope: () => scope,
      now: () => nowMs,
    });
    writer.record(makeInput({ workspaceId: 'ws-a', caseRevision: 1 }));
    nowMs += 60_000;
    writer.record(makeInput({ workspaceId: 'ws-b', caseRevision: 2 }));
    expect(existsSync(file)).toBe(true);

    // Offline revocation of ws-a removes ws-a from disk immediately on startup.
    scope = makeScope({
      workspaces: ['ws-b'],
      learning: { retentionDays: 2, maxEpisodes: 10 },
    });
    const afterPartialRevoke = createInboxObservationStore({
      file,
      readScope: () => scope,
      now: () => nowMs,
    });
    expect(afterPartialRevoke.size()).toBe(1);
    expect(readFileSync(file, 'utf8')).not.toContain('ws-a');
    expect(readFileSync(file, 'utf8')).toContain('ws-b');

    // Offline mode === off / learning disabled removes the persisted file on startup.
    scope = makeScope({ active: false, workspaces: ['ws-b'] });
    const afterOff = createInboxObservationStore({
      file,
      readScope: () => scope,
      now: () => nowMs,
    });
    expect(afterOff.size()).toBe(0);
    expect(existsSync(file)).toBe(false);

    // Re-seed and verify lazy expiration on query also removes the persisted file.
    scope = makeScope({
      workspaces: ['ws-a'],
      learning: { retentionDays: 1, maxEpisodes: 10 },
    });
    const expStore = createInboxObservationStore({
      file,
      readScope: () => scope,
      now: () => nowMs,
    });
    expStore.record(makeInput({ workspaceId: 'ws-a' }));
    expect(existsSync(file)).toBe(true);
    nowMs += 86_400_001;
    const page = expStore.query({ workspaceId: 'ws-a' });
    expect(page.items).toEqual([]);
    expect(page.summary.totalCount).toBe(0);
    expect(existsSync(file)).toBe(false);
  });

  it('paginates deterministically with keyset cursors and returns full scoped summaries', () => {
    const dir = createTempDir('inbox-obs-query-');
    const file = join(dir, 'inbox.observations.json');
    let nowMs = NOW;
    const scope = makeScope({ workspaces: ['ws-a', 'ws-b'] });

    const store = createInboxObservationStore({
      file,
      readScope: () => scope,
      now: () => nowMs,
    });

    // Two entries with identical timestamps plus a newer entry across two workspaces.
    store.record(
      makeInput({
        workspaceId: 'ws-a',
        caseRevision: 1,
        action: 'dispatch_playbook',
        playbookId: 'maintain_pr',
        prSignals: ['failingCi', 'conflict'],
        usage: {
          configuredModel: 'flash',
          responseModel: 'flash-v1',
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 30,
          cacheCreationTokens: 10,
        },
      }),
    );
    store.record(
      makeInput({
        workspaceId: 'ws-a',
        caseRevision: 2,
        action: 'defer',
        playbookId: undefined,
        prSignals: ['failingCi'],
        usage: {
          configuredModel: 'flash',
          responseModel: 'flash-v1',
          inputTokens: 50,
          outputTokens: 15,
          cacheReadTokens: 10,
        },
      }),
    );
    nowMs += 5_000;
    store.record(
      makeInput({
        workspaceId: 'ws-a',
        caseRevision: 3,
        action: 'escalate_human',
        playbookId: undefined,
        prSignals: ['changesRequested'],
      }),
    );
    store.record(
      makeInput({
        workspaceId: 'ws-b',
        caseRevision: 4,
        action: 'complete_case',
        playbookId: undefined,
        prSignals: ['merged'],
        usage: {
          configuredModel: 'pro',
          inputTokens: 200,
          outputTokens: 40,
        },
      }),
    );

    const page1 = store.query({ workspaceId: 'ws-a', limit: 2 });
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).toBeDefined();
    expect(page1.summary).toStrictEqual({
      totalCount: 3,
      withUsageCount: 2,
      byAction: {
        dispatch_playbook: 1,
        defer: 1,
        escalate_human: 1,
      },
      byPrSignal: {
        failingCi: 2,
        conflict: 1,
        changesRequested: 1,
      },
      byModel: [
        {
          configuredModel: 'flash',
          responseModel: 'flash-v1',
          callCount: 2,
          inputTokens: 150,
          outputTokens: 35,
          cacheReadTokens: 40,
          cacheCreationTokens: 10,
        },
      ],
      tokens: {
        inputTokens: 150,
        outputTokens: 35,
        cacheReadTokens: 40,
        cacheCreationTokens: 10,
      },
    });

    // Cursor remains valid across a store restart.
    const reloaded = createInboxObservationStore({
      file,
      readScope: () => scope,
      now: () => nowMs,
    });
    const page2 = reloaded.query({
      workspaceId: 'ws-a',
      limit: 2,
      cursor: page1.nextCursor,
    });
    expect(page2.items).toHaveLength(1);
    expect(page2.nextCursor).toBeUndefined();
    expect(page2.summary).toStrictEqual(page1.summary);
    expect(page1.snapshotId).toMatch(/^[0-9a-f]{64}$/);
    expect(page2.snapshotId).toBe(page1.snapshotId);

    const allIds = [...page1.items, ...page2.items].map((item) => item.id);
    expect(new Set(allIds).size).toBe(3);

    // Unscoped query aggregates both ws-a and ws-b.
    const allPage = reloaded.query({ limit: 10 });
    expect(allPage.items).toHaveLength(4);
    expect(allPage.summary.totalCount).toBe(4);
    expect(allPage.summary.withUsageCount).toBe(3);
    expect(allPage.summary.tokens.inputTokens).toBe(350);
    expect(allPage.summary.byModel).toHaveLength(2);
    expect(allPage.summary.byModel[0]!.configuredModel).toBe('flash');
    expect(allPage.summary.byModel[1]!.configuredModel).toBe('pro');
    reloaded.clear('ws-b');
    reloaded.record(makeInput({ workspaceId: 'ws-b' }));
    expect(reloaded.query().snapshotId).not.toBe(allPage.snapshotId);
    expect(reloaded.query({ workspaceId: 'ws-a' }).snapshotId).toBe(
      page1.snapshotId,
    );
  });

  it('rejects invalid query parameters, unauthorized workspaces, and unavailable scope', () => {
    const dir = createTempDir('inbox-obs-errors-');
    const file = join(dir, 'inbox.observations.json');
    let failScope = false;
    const store = createInboxObservationStore({
      file,
      readScope: () => {
        if (failScope) throw new Error('settings broken');
        return makeScope({ workspaces: ['ws-a'] });
      },
      now: () => NOW,
    });

    expect(() => store.query({ limit: 0 })).toThrow(InboxObservationError);
    expect(() => store.query({ limit: 101 })).toThrow(InboxObservationError);
    expect(() => store.query({ cursor: 'bad-cursor' })).toThrow(
      InboxObservationError,
    );
    expect(() => store.query({ workspaceId: 'ws\na' })).toThrow(
      InboxObservationError,
    );
    expect(() => store.query({ workspaceId: 'ws-b' })).toThrow(
      expect.objectContaining({ status: 403 }),
    );

    failScope = true;
    expect(() => store.query()).toThrow(
      expect.objectContaining({ status: 503 }),
    );
  });

  it('fails closed with 503 on symlink, hardlink, permissive mode, empty, oversized, duplicate, or corrupt files', () => {
    const dir = createTempDir('inbox-obs-unsafe-');
    const scope = makeScope();

    const validPayload = JSON.stringify({
      version: 1,
      observations: [
        {
          id: CASE_A,
          workspaceId: 'ws-a',
          caseId: CASE_A,
          caseRevision: 1,
          action: 'defer',
          prSignals: [],
          recordedAt: NOW,
        },
      ],
    });

    // Empty file
    const emptyFile = join(dir, 'empty.observations.json');
    writeFileSync(emptyFile, '', { mode: 0o600 });
    expect(() =>
      createInboxObservationStore({
        file: emptyFile,
        readScope: () => scope,
        now: () => NOW,
      }),
    ).toThrow(expect.objectContaining({ status: 503 }));

    // Corrupt JSON
    const corruptFile = join(dir, 'corrupt.observations.json');
    writeFileSync(corruptFile, '{bad-json', { mode: 0o600 });
    expect(() =>
      createInboxObservationStore({
        file: corruptFile,
        readScope: () => scope,
        now: () => NOW,
      }),
    ).toThrow(expect.objectContaining({ status: 503 }));

    // Extra forbidden key on disk
    const extraKeyFile = join(dir, 'extra.observations.json');
    writeFileSync(
      extraKeyFile,
      JSON.stringify({
        version: 1,
        observations: [
          {
            id: CASE_A,
            workspaceId: 'ws-a',
            caseId: CASE_A,
            caseRevision: 1,
            action: 'defer',
            prSignals: [],
            reason: 'LEAKED',
            recordedAt: NOW,
          },
        ],
      }),
      { mode: 0o600 },
    );
    expect(() =>
      createInboxObservationStore({
        file: extraKeyFile,
        readScope: () => scope,
        now: () => NOW,
      }),
    ).toThrow(expect.objectContaining({ status: 503 }));

    // Duplicate IDs
    const dupFile = join(dir, 'dup.observations.json');
    writeFileSync(
      dupFile,
      JSON.stringify({
        version: 1,
        observations: [
          {
            id: CASE_A,
            workspaceId: 'ws-a',
            caseId: CASE_A,
            caseRevision: 1,
            action: 'defer',
            prSignals: [],
            recordedAt: NOW,
          },
          {
            id: CASE_A,
            workspaceId: 'ws-a',
            caseId: CASE_B,
            caseRevision: 2,
            action: 'defer',
            prSignals: [],
            recordedAt: NOW + 1,
          },
        ],
      }),
      { mode: 0o600 },
    );
    expect(() =>
      createInboxObservationStore({
        file: dupFile,
        readScope: () => scope,
        now: () => NOW,
      }),
    ).toThrow(expect.objectContaining({ status: 503 }));

    // Symlink & hardlink & permissive mode (POSIX)
    const target = join(dir, 'target.observations.json');
    writeFileSync(target, validPayload, { mode: 0o600 });
    if (process.platform !== 'win32') {
      const symlinkFile = join(dir, 'link.observations.json');
      symlinkSync(target, symlinkFile);
      expect(() =>
        createInboxObservationStore({
          file: symlinkFile,
          readScope: () => scope,
          now: () => NOW,
        }),
      ).toThrow(expect.objectContaining({ status: 503 }));
    }

    // Hardlink
    const hardlinkFile = join(dir, 'hard.observations.json');
    linkSync(target, hardlinkFile);
    expect(() =>
      createInboxObservationStore({
        file: hardlinkFile,
        readScope: () => scope,
        now: () => NOW,
      }),
    ).toThrow(expect.objectContaining({ status: 503 }));

    // Permissive mode (POSIX)
    if (process.platform !== 'win32') {
      const worldReadable = join(dir, 'mode.observations.json');
      writeFileSync(worldReadable, validPayload, { mode: 0o600 });
      chmodSync(worldReadable, 0o644);
      expect(() =>
        createInboxObservationStore({
          file: worldReadable,
          readScope: () => scope,
          now: () => NOW,
        }),
      ).toThrow(expect.objectContaining({ status: 503 }));
    }

    // Oversized file (> 8 MiB)
    const oversized = join(dir, 'big.observations.json');
    writeFileSync(oversized, Buffer.alloc(8 * 1024 * 1024 + 16, 0x20), {
      mode: 0o600,
    });
    expect(() =>
      createInboxObservationStore({
        file: oversized,
        readScope: () => scope,
        now: () => NOW,
      }),
    ).toThrow(expect.objectContaining({ status: 503 }));
  });

  it('preserves in-memory state and throws 503 if clearing persisted observations fails', () => {
    const dir = createTempDir('inbox-obs-clear-fail-');
    const file = join(dir, 'inbox.observations.json');
    const scope = makeScope();
    const store = createInboxObservationStore({
      file,
      readScope: () => scope,
      now: () => NOW,
    });
    store.record(makeInput({ workspaceId: 'ws-a' }));
    expect(store.size()).toBe(1);

    const saved = `${file}.saved`;
    renameSync(file, saved);
    mkdirSync(file);
    try {
      expect(() => store.clear('ws-a')).toThrow(
        expect.objectContaining({ status: 503 }),
      );
      expect(store.size()).toBe(1);
      expect(() => store.clear()).toThrow(
        expect.objectContaining({ status: 503 }),
      );
      expect(store.size()).toBe(1);
    } finally {
      rmdirSync(file);
      renameSync(saved, file);
    }

    store.clear('ws-a');
    expect(store.size()).toBe(0);
    expect(existsSync(file)).toBe(false);
  });

  it('fails closed on token total safe-integer overflow', () => {
    const dir = createTempDir('inbox-obs-overflow-');
    const file = join(dir, 'inbox.observations.json');
    const scope = makeScope();
    const maxSafe = Number.MAX_SAFE_INTEGER;
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        observations: [
          {
            id: CASE_A,
            workspaceId: 'ws-a',
            caseId: CASE_A,
            caseRevision: 1,
            action: 'defer',
            prSignals: [],
            usage: { inputTokens: maxSafe },
            recordedAt: NOW,
          },
          {
            id: CASE_B,
            workspaceId: 'ws-a',
            caseId: CASE_B,
            caseRevision: 2,
            action: 'defer',
            prSignals: [],
            usage: { inputTokens: 1 },
            recordedAt: NOW + 1,
          },
        ],
      }),
      { mode: 0o600 },
    );

    const store = createInboxObservationStore({
      file,
      readScope: () => scope,
      now: () => NOW + 2,
    });
    expect(() => store.query()).toThrow(
      expect.objectContaining({ status: 503 }),
    );
  });

  it('never resurrects revoked observations after a transient disk cleanup failure and retries cleanup fail-closed', () => {
    const dir = createTempDir('inbox-obs-no-resurrect-');
    vi.stubEnv('QWEN_HOME', dir);
    const file = join(dir, 'inbox.observations.json');
    let scope = makeScope({ active: true, workspaces: ['ws-a'] });
    const store = createInboxObservationStore({
      file,
      readScope: () => scope,
      now: () => NOW,
    });
    store.record(makeInput({ workspaceId: 'ws-a' }));
    expect(store.size()).toBe(1);

    const saved = `${file}.saved`;
    renameSync(file, saved);
    mkdirSync(file);
    try {
      // Effective mode becomes off while disk cleanup fails.
      scope = makeScope({ active: false, workspaces: ['ws-a'] });
      expect(() => store.reconcile()).toThrow(
        expect.objectContaining({ status: 503 }),
      );
      expect(store.size()).toBe(0);

      // Even if mode flips back to observe before disk recovers, query stays
      // fail-closed until the stale on-disk snapshot is actually removed.
      scope = makeScope({ active: true, workspaces: ['ws-a'] });
      expect(() => store.query({ workspaceId: 'ws-a' })).toThrow(
        expect.objectContaining({ status: 503 }),
      );
    } finally {
      rmdirSync(file);
      renameSync(saved, file);
    }

    // Once disk recovers, query finishes removing the stale file and returns empty.
    const page = store.query({ workspaceId: 'ws-a' });
    expect(page.items).toEqual([]);
    expect(page.summary.totalCount).toBe(0);
    expect(existsSync(file)).toBe(false);
  });

  it('does not rewrite revoked rows during a scoped clear', () => {
    const file = join(createTempDir('inbox-obs-clear-'), 'observations.json');
    let scope = makeScope();
    const store = createInboxObservationStore({ file, readScope: () => scope });
    store.record(makeInput());
    store.record(makeInput({ workspaceId: 'ws-b' }));
    scope = makeScope({ workspaces: ['ws-a'] });
    store.clear('ws-a');
    expect(existsSync(file)).toBe(false);
    scope = makeScope();
    expect(store.query().items).toEqual([]);
  });

  it.each(['disable', 'revoke'])(
    'retries failed cleanup after restart even if settings revert (%s)',
    (change) => {
      const dir = createTempDir('inbox-obs-restart-');
      vi.stubEnv('QWEN_HOME', dir);
      const file = join(dir, 'inbox', 'observations.json');
      let scope = makeScope();
      const open = () =>
        createInboxObservationStore({ file, readScope: () => scope });
      const store = open();
      store.record(makeInput());
      store.record(makeInput({ workspaceId: 'ws-b' }));
      const kept = store.query({ workspaceId: 'ws-b' }).items;
      const removed = store
        .query()
        .items.filter(
          (row) => change === 'disable' || row.workspaceId === 'ws-a',
        );

      const saved = `${file}.saved`;
      renameSync(file, saved);
      mkdirSync(file);
      scope = makeScope({ active: change !== 'disable', workspaces: ['ws-b'] });
      expect(() => store.reconcile()).toThrow(
        expect.objectContaining({ status: 503 }),
      );
      const cleanupDir = join(dir, 'inbox-observation-cleanup');
      const [name] = readdirSync(cleanupDir);
      const marker = join(cleanupDir, name!);
      expect(JSON.parse(readFileSync(marker, 'utf8')).sort()).toEqual(
        removed.map((row) => row.id).sort(),
      );
      if (process.platform !== 'win32') {
        expect(statSync(marker).mode & 0o777).toBe(0o600);
      }
      scope = makeScope();
      rmdirSync(file);
      renameSync(saved, file);

      const restarted = open();
      expect(existsSync(marker)).toBe(false);
      expect(restarted.query().items).toEqual(change === 'disable' ? [] : kept);
      if (change === 'disable') {
        expect(existsSync(file)).toBe(false);
      } else {
        expect(readFileSync(file, 'utf8')).not.toContain('ws-a');
      }
      restarted.record(makeInput());
      expect(open().query({ workspaceId: 'ws-a' }).items).toHaveLength(1);
    },
  );

  it('matches cleanup markers across symlinked parent paths and rejects unsafe cleanup dirs or duplicate marker IDs', () => {
    if (process.platform !== 'win32') {
      const dir = createTempDir('inbox-obs-symlink-key-');
      vi.stubEnv('QWEN_HOME', dir);
      const realInboxDir = join(dir, 'real-inbox');
      const linkInboxDir = join(dir, 'link-inbox');
      mkdirSync(realInboxDir, { mode: 0o700 });
      symlinkSync(realInboxDir, linkInboxDir);

      const viaLink = join(linkInboxDir, 'observations.json');
      const viaReal = join(realInboxDir, 'observations.json');
      let scope = makeScope({ workspaces: ['ws-a'] });

      const store = createInboxObservationStore({
        file: viaLink,
        readScope: () => scope,
        now: () => NOW,
      });
      store.record(makeInput({ workspaceId: 'ws-a' }));

      const saved = `${viaReal}.saved`;
      renameSync(viaReal, saved);
      mkdirSync(viaReal);
      scope = makeScope({ active: false, workspaces: ['ws-a'] });
      expect(() => store.reconcile()).toThrow(
        expect.objectContaining({ status: 503 }),
      );

      scope = makeScope({ active: true, workspaces: ['ws-a'] });
      rmdirSync(viaReal);
      renameSync(saved, viaReal);

      // Reopen via real path instead of symlinked path: marker key must match.
      const restarted = createInboxObservationStore({
        file: viaReal,
        readScope: () => scope,
        now: () => NOW,
      });
      expect(restarted.query().items).toEqual([]);
      expect(existsSync(viaReal)).toBe(false);

      // Symlinked cleanup directory must fail closed with 503.
      const altHome = createTempDir('inbox-obs-bad-cleanup-dir-');
      vi.stubEnv('QWEN_HOME', altHome);
      const decoyDir = join(altHome, 'decoy');
      mkdirSync(decoyDir, { mode: 0o700 });
      symlinkSync(decoyDir, join(altHome, 'inbox-observation-cleanup'));
      expect(() =>
        createInboxObservationStore({
          file: viaReal,
          readScope: () => scope,
          now: () => NOW,
        }),
      ).toThrow(expect.objectContaining({ status: 503 }));
    }

    // Duplicate UUIDs inside a cleanup marker file must fail closed with 503.
    const dupHome = createTempDir('inbox-obs-dup-marker-');
    vi.stubEnv('QWEN_HOME', dupHome);
    const otherFile = join(dupHome, 'other.observations.json');
    let otherScope = makeScope({ workspaces: ['ws-a'] });
    const otherStore = createInboxObservationStore({
      file: otherFile,
      readScope: () => otherScope,
      now: () => NOW,
    });
    otherStore.record(makeInput({ workspaceId: 'ws-a' }));
    const otherSaved = `${otherFile}.saved`;
    renameSync(otherFile, otherSaved);
    mkdirSync(otherFile);
    otherScope = makeScope({ active: false, workspaces: ['ws-a'] });
    expect(() => otherStore.reconcile()).toThrow(
      expect.objectContaining({ status: 503 }),
    );
    rmdirSync(otherFile);
    renameSync(otherSaved, otherFile);

    const cleanupDir = join(dupHome, 'inbox-observation-cleanup');
    const [markerName] = readdirSync(cleanupDir);
    expect(markerName).toBeDefined();
    writeFileSync(
      join(cleanupDir, markerName!),
      JSON.stringify([CASE_A, CASE_A]),
      { mode: 0o600 },
    );
    expect(() =>
      createInboxObservationStore({
        file: otherFile,
        readScope: () => makeScope({ workspaces: ['ws-a'] }),
        now: () => NOW,
      }),
    ).toThrow(expect.objectContaining({ status: 503 }));
  });

  it('rejects non-canonical base64url cursors and timestamps past Date range', () => {
    const dir = createTempDir('inbox-obs-cursor-');
    const file = join(dir, 'inbox.observations.json');
    const scope = makeScope({ workspaces: ['ws-a'] });
    const store = createInboxObservationStore({
      file,
      readScope: () => scope,
      now: () => NOW,
    });
    // Non-canonical padding bit set in last base64url character.
    const canonical = Buffer.from(
      JSON.stringify([NOW, CASE_A]),
      'utf8',
    ).toString('base64url');
    const altered =
      canonical.slice(0, -1) + (canonical.endsWith('Q') ? 'R' : 'Q');
    expect(() => store.query({ cursor: `v1:${altered}` })).toThrow(
      expect.objectContaining({ status: 400 }),
    );

    const badTimeFile = join(dir, 'bad-time.observations.json');
    writeFileSync(
      badTimeFile,
      JSON.stringify({
        version: 1,
        observations: [
          {
            id: CASE_A,
            workspaceId: 'ws-a',
            caseId: CASE_A,
            caseRevision: 1,
            action: 'defer',
            prSignals: [],
            recordedAt: 8_640_000_000_000_001,
          },
        ],
      }),
      { mode: 0o600 },
    );
    expect(() =>
      createInboxObservationStore({
        file: badTimeFile,
        readScope: () => scope,
        now: () => NOW,
      }),
    ).toThrow(expect.objectContaining({ status: 503 }));
  });
});
