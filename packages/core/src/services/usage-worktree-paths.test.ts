/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import {
  _resetWorktreeTranscriptIndexCacheForTest,
  canonicalizeWorktreePersistedRecords,
} from './usage-worktree-paths.js';
import type { UsageSummaryRecord } from './usageHistoryService.js';

function makeRecord(sessionId: string, project: string): UsageSummaryRecord {
  return {
    version: 1,
    sessionId,
    timestamp: 1_700_000_000_000,
    startTime: 1_700_000_000_000,
    project,
    durationMs: 100,
    totalLatencyMs: 50,
    models: {},
    tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
    files: { linesAdded: 0, linesRemoved: 0 },
  };
}

describe('usage-worktree-paths bounded directory cache', () => {
  let root: string;
  const repoRoot = '/repo/main';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), 'usage-wt-cache-'));
    _resetWorktreeTranscriptIndexCacheForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    _resetWorktreeTranscriptIndexCacheForTest();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function chatsDirOf(project: string): string {
    return path.join(new Storage(project, root).getProjectDir(), 'chats');
  }

  function backdateDir(dir: string): void {
    const old = new Date(Date.now() - 10_000);
    fs.utimesSync(dir, old, old);
  }

  it('reuses cached present and missing directory indexes across warm canonicalization passes with zero readdirs', async () => {
    const ancestorChats = chatsDirOf(repoRoot);
    fs.mkdirSync(ancestorChats, { recursive: true });
    const records: UsageSummaryRecord[] = [];
    for (let i = 0; i < 20; i++) {
      const sid = `sess-${i}`;
      fs.writeFileSync(path.join(ancestorChats, `${sid}.jsonl`), '{}\n');
      records.push(makeRecord(sid, `${repoRoot}/.qwen/worktrees/wt-${i}`));
    }
    backdateDir(ancestorChats);
    backdateDir(path.dirname(ancestorChats));
    backdateDir(path.join(root, 'projects'));

    const first = await canonicalizeWorktreePersistedRecords(records, root);
    expect(first.every((r) => r.project === repoRoot)).toBe(true);

    const readdirSpy = vi.spyOn(fs.promises, 'readdir');
    const statSpy = vi.spyOn(fs.promises, 'stat');

    const second = await canonicalizeWorktreePersistedRecords(records, root);
    expect(second.every((r) => r.project === repoRoot)).toBe(true);
    // Warm pass verifies directory stamps without re-reading directories and
    // without per-file stat fanout across 20 worktrees.
    expect(readdirSpy).not.toHaveBeenCalled();
    expect(statSpy.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it('invalidates negative and positive caches when a worktree transcript is created, archived, or removed', async () => {
    const wtProject = `${repoRoot}/.qwen/worktrees/wt-live`;
    const ancestorChats = chatsDirOf(repoRoot);
    const wtChats = chatsDirOf(wtProject);
    fs.mkdirSync(ancestorChats, { recursive: true });
    fs.writeFileSync(path.join(ancestorChats, 's1.jsonl'), '{}\n');
    backdateDir(ancestorChats);
    backdateDir(path.dirname(ancestorChats));
    backdateDir(path.join(root, 'projects'));

    const input = [makeRecord('s1', wtProject)];
    expect(
      (await canonicalizeWorktreePersistedRecords(input, root))[0]?.project,
    ).toBe(repoRoot);

    // Creating the worktree's own project + chats + transcript updates
    // `<root>/projects` mtime and invalidates the cached `missing-project`.
    fs.mkdirSync(wtChats, { recursive: true });
    fs.writeFileSync(path.join(wtChats, 's1.jsonl'), '{}\n');
    expect(
      (await canonicalizeWorktreePersistedRecords(input, root))[0]?.project,
    ).toBe(wtProject);

    // Move worktree transcript to chats/archive and backdate; ownership stays wtProject.
    const wtArchive = path.join(wtChats, 'archive');
    fs.mkdirSync(wtArchive, { recursive: true });
    fs.renameSync(
      path.join(wtChats, 's1.jsonl'),
      path.join(wtArchive, 's1.jsonl'),
    );
    expect(
      (await canonicalizeWorktreePersistedRecords(input, root))[0]?.project,
    ).toBe(wtProject);

    // Remove the archived worktree transcript; ownership falls back to repoRoot.
    fs.rmSync(path.join(wtArchive, 's1.jsonl'));
    expect(
      (await canonicalizeWorktreePersistedRecords(input, root))[0]?.project,
    ).toBe(repoRoot);
  });

  it.skipIf(
    process.platform === 'win32' ||
      (typeof process.getuid === 'function' && process.getuid() === 0),
  )(
    'falls back to per-file active and archive stats when chatsDir cannot be listed',
    async () => {
      const wtProject = `${repoRoot}/.qwen/worktrees/wt-nolist`;
      const ancestorChats = chatsDirOf(repoRoot);
      const wtChats = chatsDirOf(wtProject);
      const wtArchive = path.join(wtChats, 'archive');
      fs.mkdirSync(ancestorChats, { recursive: true });
      fs.mkdirSync(wtArchive, { recursive: true });
      fs.writeFileSync(path.join(ancestorChats, 'active.jsonl'), '{}\n');
      fs.writeFileSync(path.join(ancestorChats, 'archived.jsonl'), '{}\n');
      fs.writeFileSync(path.join(wtChats, 'active.jsonl'), '{}\n');
      fs.writeFileSync(path.join(wtArchive, 'archived.jsonl'), '{}\n');

      fs.chmodSync(wtChats, 0o111);
      try {
        const out = await canonicalizeWorktreePersistedRecords(
          [makeRecord('active', wtProject), makeRecord('archived', wtProject)],
          root,
        );
        expect(out[0]?.project).toBe(wtProject);
        expect(out[1]?.project).toBe(wtProject);
      } finally {
        fs.chmodSync(wtChats, 0o755);
      }
    },
  );

  it('follows valid symlinked transcripts and ignores broken symlinks', async () => {
    const wtProject = `${repoRoot}/.qwen/worktrees/wt-sym`;
    const ancestorChats = chatsDirOf(repoRoot);
    const targetDir = path.join(root, 'external');
    fs.mkdirSync(ancestorChats, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });
    const realTranscript = path.join(targetDir, 'real.jsonl');
    fs.writeFileSync(realTranscript, '{}\n');
    fs.symlinkSync(realTranscript, path.join(ancestorChats, 'valid.jsonl'));
    fs.symlinkSync(
      path.join(targetDir, 'missing.jsonl'),
      path.join(ancestorChats, 'broken.jsonl'),
    );

    const out = await canonicalizeWorktreePersistedRecords(
      [makeRecord('valid', wtProject), makeRecord('broken', wtProject)],
      root,
    );
    expect(out[0]?.project).toBe(repoRoot);
    expect(out[1]?.project).toBe(wtProject);
  });
});
