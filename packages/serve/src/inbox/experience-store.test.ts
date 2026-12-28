/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createInboxExperienceStore,
  ExperienceStoreError,
  MAX_EXPERIENCE_ENTRIES,
  MAX_EXPERIENCE_GUIDANCE_BYTES,
  MAX_EXPERIENCE_TITLE_BYTES,
} from './experience-store.js';

const dirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('createInboxExperienceStore', () => {
  it('persists entries atomically with 0600 mode, reloads cleanly, and preserves lifecycle timestamps', () => {
    const dir = createTempDir('inbox-exp-');
    const file = join(dir, 'nested', 'experience.json');
    let clock = 1_700_000_000_000;
    const authorized = new Set(['ws-a', 'ws-b']);

    const store = createInboxExperienceStore({
      file,
      isWorkspaceAuthorized: (ws) => authorized.has(ws),
      now: () => clock,
    });

    const created = store.upsert({
      workspaceId: 'ws-a',
      eventKinds: ['pr_attention', 'pr_attention'],
      prSignals: ['failingCi', 'failingCi', 'conflict'],
      title: '  Ignore\tflaky\u001b[31m lint\nstep  ',
      guidance: 'Check\u0000 CI logs\r\nbefore re-running.',
      evidenceEpisodeIds: ['ep-1', 'ep-2', 'ep-1'],
    });

    expect(created.id).toBeTruthy();
    expect(created.status).toBe('active');
    expect(created.eventKinds).toEqual(['pr_attention']);
    expect(created.prSignals).toEqual(['failingCi', 'conflict']);
    expect(created.evidenceEpisodeIds).toEqual(['ep-1', 'ep-2']);
    expect(created.title).toBe('Ignore flaky [31m lint step');
    expect(created.guidance).toBe('Check CI logs before re-running.');
    expect(created.createdAt).toBe(1_700_000_000_000);
    expect(created.updatedAt).toBe(1_700_000_000_000);

    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }

    clock = 1_700_000_005_000;
    const staled = store.setStatus(created.id, 'stale');
    expect(staled.status).toBe('stale');
    expect(staled.createdAt).toBe(created.createdAt);
    expect(staled.updatedAt).toBe(1_700_000_005_000);

    // Updating without explicit status preserves current non-active status.
    clock = 1_700_000_010_000;
    const updated = store.upsert({
      id: created.id,
      workspaceId: 'ws-a',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      title: 'Updated title',
      guidance: 'Updated guidance',
      evidenceEpisodeIds: ['ep-1', 'ep-2', 'ep-3'],
    });
    expect(updated.status).toBe('stale');
    expect(updated.createdAt).toBe(created.createdAt);
    expect(updated.updatedAt).toBe(1_700_000_010_000);

    // Reload from disk in a fresh store instance.
    const reloaded = createInboxExperienceStore({
      file,
      isWorkspaceAuthorized: (ws) => authorized.has(ws),
      now: () => clock,
    });
    expect(reloaded.get(created.id)).toEqual(updated);
    expect(reloaded.list()).toEqual([updated]);
    expect(reloaded.list({ status: 'active' })).toEqual([]);
    expect(reloaded.list({ workspaceId: 'ws-a', status: 'stale' })).toEqual([
      updated,
    ]);

    expect(reloaded.delete(created.id)).toEqual({ deleted: true });
    expect(reloaded.list()).toEqual([]);
  });

  it('keeps updatedAt monotonic and survives reload when the clock moves backwards', () => {
    const dir = createTempDir('inbox-exp-clock-');
    const file = join(dir, 'experience.json');
    const authorized = new Set(['ws-a']);
    let clock = 2000;
    const store = createInboxExperienceStore({
      file,
      isWorkspaceAuthorized: (ws) => authorized.has(ws),
      now: () => clock,
    });

    const created = store.upsert({
      id: 'exp-clock',
      workspaceId: 'ws-a',
      eventKinds: ['turn_errored'],
      title: 'Created',
      guidance: 'Original guidance.',
      evidenceEpisodeIds: ['ep-1'],
    });
    expect(created.createdAt).toBe(2000);
    expect(created.updatedAt).toBe(2000);

    clock = 1000;
    const updated = store.upsert({
      id: 'exp-clock',
      workspaceId: 'ws-a',
      eventKinds: ['turn_errored'],
      title: 'Updated',
      guidance: 'Updated guidance.',
      evidenceEpisodeIds: ['ep-1'],
    });
    expect(updated.createdAt).toBe(2000);
    expect(updated.updatedAt).toBe(2000);

    const statusChanged = store.setStatus('exp-clock', 'stale');
    expect(statusChanged.createdAt).toBe(2000);
    expect(statusChanged.updatedAt).toBe(2000);
    expect(statusChanged.status).toBe('stale');

    const reloaded = createInboxExperienceStore({
      file,
      isWorkspaceAuthorized: (ws) => authorized.has(ws),
      now: () => clock,
    });
    expect(reloaded.get('exp-clock')).toEqual(statusChanged);
  });

  it('rejects unknown fields, empty required fields, invalid prSignals, and oversized UTF-8 payloads', () => {
    const dir = createTempDir('inbox-exp-val-');
    const store = createInboxExperienceStore({
      file: join(dir, 'experience.json'),
      isWorkspaceAuthorized: () => true,
    });

    const base = {
      workspaceId: 'ws-a',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      title: 'CI triage note',
      guidance: 'Inspect failing shard first.',
      evidenceEpisodeIds: ['ep-1'],
    };

    const invalidInputs: unknown[] = [
      null,
      [],
      { ...base, extra: true },
      { ...base, createdAt: 123 },
      { ...base, workspaceId: '' },
      { ...base, workspaceId: ' ws-a ' },
      { ...base, workspaceId: 'ws\u0000a' },
      { ...base, eventKinds: [] },
      { ...base, eventKinds: ['unknown_kind'] },
      { ...base, prSignals: [] },
      { ...base, eventKinds: ['turn_errored'], prSignals: ['failingCi'] },
      { ...base, evidenceEpisodeIds: [] },
      { ...base, evidenceEpisodeIds: [''] },
      { ...base, title: '   \u0000\t\n  ' },
      { ...base, guidance: '\u0007\r\n' },
      { ...base, title: 'a'.repeat(MAX_EXPERIENCE_TITLE_BYTES + 1) },
      {
        ...base,
        title: '界'.repeat(Math.ceil(MAX_EXPERIENCE_TITLE_BYTES / 3)),
      },
      { ...base, guidance: 'b'.repeat(MAX_EXPERIENCE_GUIDANCE_BYTES + 1) },
      {
        ...base,
        guidance: '界'.repeat(Math.ceil(MAX_EXPERIENCE_GUIDANCE_BYTES / 3)),
      },
      { ...base, title: `a${' '.repeat(16_384)}` },
      { ...base, guidance: `a${' '.repeat(16_384)}` },
      { ...base, id: '.' },
      { ...base, id: '..' },
      { ...base, id: '\uD800' },
      { ...base, id: 'bad\uDC00id' },
      { ...base, status: 'archived' },
    ];

    for (const candidate of invalidInputs) {
      expect(() => store.upsert(candidate)).toThrowError(ExperienceStoreError);
      try {
        store.upsert(candidate);
      } catch (error) {
        expect((error as ExperienceStoreError).status).toBe(400);
      }
    }

    for (const invalidId of ['.', '..', '\uD800', 'bad\uDC00id']) {
      try {
        store.get(invalidId);
        expect.unreachable('Expected ExperienceStoreError(400)');
      } catch (error) {
        expect(error).toBeInstanceOf(ExperienceStoreError);
        expect((error as ExperienceStoreError).status).toBe(400);
      }
    }

    // Exact byte-limit boundary is accepted.
    const exact = store.upsert({
      ...base,
      title: 'a'.repeat(MAX_EXPERIENCE_TITLE_BYTES),
      guidance: 'b'.repeat(MAX_EXPERIENCE_GUIDANCE_BYTES),
    });
    expect(Buffer.byteLength(exact.title, 'utf8')).toBe(
      MAX_EXPERIENCE_TITLE_BYTES,
    );
    expect(Buffer.byteLength(exact.guidance, 'utf8')).toBe(
      MAX_EXPERIENCE_GUIDANCE_BYTES,
    );

    const rawLimit = store.upsert({
      ...base,
      title: `a${' '.repeat(16_383)}`,
    });
    expect(rawLimit.title).toBe('a');
  });

  it('caps stored entries at the limit while still allowing updates of existing entries', () => {
    const dir = createTempDir('inbox-exp-cap-');
    const file = join(dir, 'experience.json');
    const rows = Array.from({ length: MAX_EXPERIENCE_ENTRIES }, (_, index) => ({
      id: `exp-${String(index).padStart(4, '0')}`,
      workspaceId: 'ws-a',
      eventKinds: ['turn_errored'],
      title: `Title ${index}`,
      guidance: `Guidance ${index}`,
      evidenceEpisodeIds: ['ep-1'],
      status: 'active',
      createdAt: 100,
      updatedAt: 100,
    }));
    writeFileSync(file, JSON.stringify(rows), { mode: 0o600 });

    const store = createInboxExperienceStore({
      file,
      isWorkspaceAuthorized: () => true,
      now: () => 200,
    });
    expect(store.list()).toHaveLength(MAX_EXPERIENCE_ENTRIES);

    try {
      store.upsert({
        workspaceId: 'ws-a',
        eventKinds: ['turn_errored'],
        title: 'One too many',
        guidance: 'Rejected.',
        evidenceEpisodeIds: ['ep-1'],
      });
      expect.unreachable('Expected ExperienceStoreError(400)');
    } catch (error) {
      expect(error).toBeInstanceOf(ExperienceStoreError);
      expect((error as ExperienceStoreError).status).toBe(400);
    }

    const updated = store.upsert({
      id: 'exp-0000',
      workspaceId: 'ws-a',
      eventKinds: ['turn_errored'],
      title: 'Updated at cap',
      guidance: 'Still allowed.',
      evidenceEpisodeIds: ['ep-1'],
    });
    expect(updated.id).toBe('exp-0000');
    expect(updated.title).toBe('Updated at cap');
    expect(store.list()).toHaveLength(MAX_EXPERIENCE_ENTRIES);
  });

  it('orders same-timestamp entries by code-unit id order regardless of insertion order', () => {
    const ids = ['\u00e9', 'e\u0301', 'i', 'I'];
    const build = (prefix: string, order: string[]) => {
      const dir = createTempDir(prefix);
      const store = createInboxExperienceStore({
        file: join(dir, 'experience.json'),
        isWorkspaceAuthorized: () => true,
        now: () => 100,
      });
      for (const id of order) {
        store.upsert({
          id,
          workspaceId: 'ws-a',
          eventKinds: ['turn_errored'],
          title: `Title ${id}`,
          guidance: 'Guidance.',
          evidenceEpisodeIds: ['ep-1'],
        });
      }
      return store;
    };

    expect(
      build('inbox-exp-order-a-', ids)
        .listForWorkspace('ws-a')
        .map((entry) => entry.id),
    ).toEqual(['I', 'e\u0301', 'i', '\u00e9']);
    expect(
      build('inbox-exp-order-b-', [...ids].reverse())
        .list()
        .map((entry) => entry.id),
    ).toEqual(['I', 'e\u0301', 'i', '\u00e9']);
  });

  it('enforces live workspace authorization and immediately hides revoked workspaces', () => {
    const dir = createTempDir('inbox-exp-auth-');
    const authorized = new Set(['ws-a', 'ws-b']);
    const store = createInboxExperienceStore({
      file: join(dir, 'experience.json'),
      isWorkspaceAuthorized: (ws) => authorized.has(ws),
    });

    const a = store.upsert({
      id: 'exp-a',
      workspaceId: 'ws-a',
      eventKinds: ['turn_errored'],
      title: 'A note',
      guidance: 'Keep A isolated.',
      evidenceEpisodeIds: ['ep-a'],
    });
    const b = store.upsert({
      id: 'exp-b',
      workspaceId: 'ws-b',
      eventKinds: ['turn_errored'],
      title: 'B note',
      guidance: 'Keep B isolated.',
      evidenceEpisodeIds: ['ep-b'],
    });

    // Cannot move an existing entry across workspaces.
    expect(() =>
      store.upsert({
        id: a.id,
        workspaceId: 'ws-b',
        eventKinds: ['turn_errored'],
        title: 'Move attempt',
        guidance: 'Should fail.',
        evidenceEpisodeIds: ['ep-a'],
      }),
    ).toThrowError(ExperienceStoreError);
    try {
      store.upsert({
        id: a.id,
        workspaceId: 'ws-b',
        eventKinds: ['turn_errored'],
        title: 'Move attempt',
        guidance: 'Should fail.',
        evidenceEpisodeIds: ['ep-a'],
      });
    } catch (error) {
      expect((error as ExperienceStoreError).status).toBe(403);
    }

    // Revoke ws-a trust -> immediately invisible everywhere.
    authorized.delete('ws-a');
    expect(store.list()).toEqual([b]);
    expect(store.listForWorkspace('ws-a')).toEqual([]);
    expect(store.listForWorkspace('ws-b')).toEqual([b]);

    for (const op of [
      () => store.get(a.id),
      () => store.setStatus(a.id, 'disabled'),
      () => store.delete(a.id),
      // Cannot overwrite a hidden revoked workspace entry via its id.
      () =>
        store.upsert({
          id: a.id,
          workspaceId: 'ws-b',
          eventKinds: ['turn_errored'],
          title: 'Hijack attempt',
          guidance: 'Must not overwrite hidden entry.',
          evidenceEpisodeIds: ['ep-b'],
        }),
    ]) {
      try {
        op();
        expect.unreachable('Expected ExperienceStoreError(404)');
      } catch (error) {
        expect(error).toBeInstanceOf(ExperienceStoreError);
        expect((error as ExperienceStoreError).status).toBe(404);
      }
    }

    for (const op of [
      () => store.list({ workspaceId: 'ws-a' }),
      () =>
        store.upsert({
          workspaceId: 'ws-a',
          eventKinds: ['turn_errored'],
          title: 'Unauthorized write',
          guidance: 'Must fail with 403.',
          evidenceEpisodeIds: ['ep-a'],
        }),
    ]) {
      try {
        op();
        expect.unreachable('Expected ExperienceStoreError(403)');
      } catch (error) {
        expect(error).toBeInstanceOf(ExperienceStoreError);
        expect((error as ExperienceStoreError).status).toBe(403);
      }
    }

    // Re-granting trust restores the original entry instead of losing it.
    authorized.add('ws-a');
    expect(store.get(a.id)).toEqual(a);
    expect(store.listForWorkspace('ws-a')).toEqual([a]);
    expect(store.list()).toHaveLength(2);
    expect(store.list()).toEqual(expect.arrayContaining([a, b]));
  });

  it('fails closed on unsafe permissions, symlinks, hardlinks, and corrupted files', () => {
    const dir = createTempDir('inbox-exp-unsafe-');

    const corrupted = join(dir, 'corrupted.json');
    writeFileSync(corrupted, '[{"id":"x"}]', { mode: 0o600 });
    expect(() =>
      createInboxExperienceStore({
        file: corrupted,
        isWorkspaceAuthorized: () => true,
      }),
    ).toThrow();

    const duplicateIds = join(dir, 'duplicate.json');
    const validRow = {
      id: 'dup-1',
      workspaceId: 'ws-a',
      eventKinds: ['turn_errored'],
      title: 'Title',
      guidance: 'Guidance',
      evidenceEpisodeIds: ['ep-1'],
      status: 'active',
      createdAt: 100,
      updatedAt: 100,
    };
    writeFileSync(duplicateIds, JSON.stringify([validRow, validRow]), {
      mode: 0o600,
    });
    expect(() =>
      createInboxExperienceStore({
        file: duplicateIds,
        isWorkspaceAuthorized: () => true,
      }),
    ).toThrow(/Duplicate inbox experience entry id/);

    const dotId = join(dir, 'dot-id.json');
    writeFileSync(dotId, JSON.stringify([{ ...validRow, id: '..' }]), {
      mode: 0o600,
    });
    expect(() =>
      createInboxExperienceStore({
        file: dotId,
        isWorkspaceAuthorized: () => true,
      }),
    ).toThrow();

    const controlTampered = join(dir, 'control.json');
    writeFileSync(
      controlTampered,
      JSON.stringify([{ ...validRow, guidance: 'bad\u0000text' }]),
      { mode: 0o600 },
    );
    expect(() =>
      createInboxExperienceStore({
        file: controlTampered,
        isWorkspaceAuthorized: () => true,
      }),
    ).toThrow();

    if (process.platform === 'win32') return;

    const worldReadable = join(dir, 'world.json');
    writeFileSync(worldReadable, '[]', { mode: 0o644 });
    chmodSync(worldReadable, 0o644);
    expect(() =>
      createInboxExperienceStore({
        file: worldReadable,
        isWorkspaceAuthorized: () => true,
      }),
    ).toThrow(/Unsafe inbox experience store/);

    const target = join(dir, 'target.json');
    writeFileSync(target, '[]', { mode: 0o600 });
    const symlinked = join(dir, 'link.json');
    symlinkSync(target, symlinked);
    expect(() =>
      createInboxExperienceStore({
        file: symlinked,
        isWorkspaceAuthorized: () => true,
      }),
    ).toThrow(/Unsafe inbox experience store/);

    const hardlinked = join(dir, 'hardlink.json');
    linkSync(target, hardlinked);
    expect(() =>
      createInboxExperienceStore({
        file: hardlinked,
        isWorkspaceAuthorized: () => true,
      }),
    ).toThrow(/Unsafe inbox experience store/);

    // If a symlink is placed at target before write, persistence refuses and leaves memory clean.
    const liveFile = join(dir, 'live.json');
    const liveStore = createInboxExperienceStore({
      file: liveFile,
      isWorkspaceAuthorized: () => true,
    });
    symlinkSync(target, liveFile);
    expect(() =>
      liveStore.upsert({
        workspaceId: 'ws-a',
        eventKinds: ['turn_errored'],
        title: 'Blocked',
        guidance: 'Should not persist through symlink.',
        evidenceEpisodeIds: ['ep-1'],
      }),
    ).toThrow(/Unsafe inbox experience store/);
    expect(liveStore.list()).toEqual([]);
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual(
      [],
    );
  });
});
