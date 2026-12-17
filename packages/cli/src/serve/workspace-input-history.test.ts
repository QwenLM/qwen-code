/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  appendWorkspaceInputHistory,
  deleteWorkspaceInputHistoryEntry,
  extractPromptHistoryText,
  getPendingInputHistoryEchoPathCountForTesting,
  getWorkspaceInputHistoryFilePath,
  MAX_WORKSPACE_INPUT_HISTORY_ENTRIES,
  MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS,
  readWorkspaceInputHistory,
  resetPendingInputHistoryEchoesForTesting,
  setWorkspaceInputHistoryPinned,
} from './workspace-input-history.js';

describe('workspace-input-history', () => {
  const originalQwenHome = process.env['QWEN_HOME'];
  let scratch: string;
  let workspaceA: string;
  let workspaceB: string;

  beforeEach(async () => {
    resetPendingInputHistoryEchoesForTesting();
    scratch = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-workspace-input-history-'),
    );
    const home = path.join(scratch, 'home');
    workspaceA = path.join(scratch, 'workspace-a');
    workspaceB = path.join(scratch, 'workspace-b');
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(workspaceA, { recursive: true });
    await fs.mkdir(workspaceB, { recursive: true });
    process.env['QWEN_HOME'] = home;
  });

  afterEach(async () => {
    if (originalQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = originalQwenHome;
    }
    await fs.rm(scratch, { recursive: true, force: true });
  });

  it('returns empty snapshot when no history file exists', async () => {
    const snapshot = await readWorkspaceInputHistory(workspaceA, 'prompt');
    expect(snapshot.kind).toBe('prompt');
    expect(snapshot.entries).toEqual([]);
    expect(snapshot.revision).toMatch(/^[0-9a-f]{16}$/);
  });

  it('appends, trims, deduplicates to newest, and isolates by workspace', async () => {
    await appendWorkspaceInputHistory(workspaceA, 'prompt', '  first  ');
    await appendWorkspaceInputHistory(workspaceA, 'prompt', 'second');
    await appendWorkspaceInputHistory(workspaceA, 'prompt', 'first');
    await appendWorkspaceInputHistory(workspaceB, 'prompt', 'other-workspace');

    const snapA = await readWorkspaceInputHistory(workspaceA, 'prompt');
    const snapB = await readWorkspaceInputHistory(workspaceB, 'prompt');
    expect(snapA.entries).toEqual(['second', 'first']);
    expect(snapB.entries).toEqual(['other-workspace']);
  });

  it('ignores blank and oversized entries without creating files', async () => {
    expect(
      await appendWorkspaceInputHistory(workspaceA, 'prompt', '   \n\t  '),
    ).toBeNull();
    expect(
      await appendWorkspaceInputHistory(
        workspaceA,
        'prompt',
        'x'.repeat(MAX_WORKSPACE_INPUT_HISTORY_ENTRY_CHARS + 1),
      ),
    ).toBeNull();

    const filePath = getWorkspaceInputHistoryFilePath(workspaceA, 'prompt');
    await expect(fs.access(filePath)).rejects.toThrow();
  });

  it('caps stored entries at MAX_WORKSPACE_INPUT_HISTORY_ENTRIES and honors limit', async () => {
    for (let i = 1; i <= MAX_WORKSPACE_INPUT_HISTORY_ENTRIES + 15; i++) {
      await appendWorkspaceInputHistory(workspaceA, 'prompt', `prompt-${i}`);
    }

    const full = await readWorkspaceInputHistory(workspaceA, 'prompt');
    expect(full.entries).toHaveLength(MAX_WORKSPACE_INPUT_HISTORY_ENTRIES);
    expect(full.entries[0]).toBe('prompt-16');
    expect(full.entries[full.entries.length - 1]).toBe(
      `prompt-${MAX_WORKSPACE_INPUT_HISTORY_ENTRIES + 15}`,
    );

    const limited = await readWorkspaceInputHistory(workspaceA, 'prompt', 3);
    expect(limited.entries).toEqual(['prompt-113', 'prompt-114', 'prompt-115']);
  });

  it('serializes concurrent appends without dropping entries', async () => {
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        appendWorkspaceInputHistory(workspaceA, 'prompt', `concurrent-${i}`),
      ),
    );

    const snap = await readWorkspaceInputHistory(workspaceA, 'prompt');
    expect(snap.entries).toHaveLength(20);
    expect(new Set(snap.entries).size).toBe(20);
  });

  it('shares Storage.getHistoryFilePath() in the TUI oldest-first format', async () => {
    const shellFile = new Storage(workspaceA).getHistoryFilePath();
    expect(getWorkspaceInputHistoryFilePath(workspaceA, 'shell')).toBe(
      shellFile,
    );

    // TUI useShellHistory loads oldest-first JSON and reverses it for Up key.
    await fs.mkdir(path.dirname(shellFile), { recursive: true });
    await fs.writeFile(
      shellFile,
      JSON.stringify(['ls -la', 'git status']),
      'utf8',
    );

    const before = await readWorkspaceInputHistory(workspaceA, 'shell');
    expect(before.entries).toEqual(['ls -la', 'git status']);

    await appendWorkspaceInputHistory(workspaceA, 'shell', 'npm test');
    const after = await readWorkspaceInputHistory(workspaceA, 'shell');
    expect(after.entries).toEqual(['ls -la', 'git status', 'npm test']);

    // TUI reload sees npm test as the newest command on the first Up key.
    const rawOnDisk = JSON.parse(await fs.readFile(shellFile, 'utf8'));
    expect(rawOnDisk).toEqual(['ls -la', 'git status', 'npm test']);
  });

  it('preserves legacy line-based shell history including continuations', async () => {
    const shellFile = getWorkspaceInputHistoryFilePath(workspaceA, 'shell');
    await fs.mkdir(path.dirname(shellFile), { recursive: true });
    await fs.writeFile(shellFile, 'echo start\nprintf "a\\\nb"\n', 'utf8');

    expect(
      (await readWorkspaceInputHistory(workspaceA, 'shell')).entries,
    ).toEqual(['echo start', 'printf "a b"']);
    await appendWorkspaceInputHistory(workspaceA, 'shell', 'npm test');
    expect(JSON.parse(await fs.readFile(shellFile, 'utf8'))).toEqual([
      'echo start',
      'printf "a b"',
      'npm test',
    ]);
  });

  it('refuses to overwrite a malformed prompt history file', async () => {
    const filePath = getWorkspaceInputHistoryFilePath(workspaceA, 'prompt');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, '{not valid json', 'utf8');

    await expect(
      readWorkspaceInputHistory(workspaceA, 'prompt'),
    ).rejects.toThrow();
    await expect(
      appendWorkspaceInputHistory(workspaceA, 'prompt', 'new entry'),
    ).rejects.toThrow();
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(
      '{not valid json',
    );

    const invalidShape = JSON.stringify(['valid prompt', { bad: true }]);
    await fs.writeFile(filePath, invalidShape, 'utf8');
    await expect(
      appendWorkspaceInputHistory(workspaceA, 'prompt', 'also rejected'),
    ).rejects.toThrow(/Invalid workspace input history file/);
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(invalidShape);

    const invalidV2 = JSON.stringify({
      version: 2,
      items: [{ text: 'bad count', count: 0, lastUsedAt: 1000 }],
    });
    await fs.writeFile(filePath, invalidV2, 'utf8');
    await expect(
      appendWorkspaceInputHistory(workspaceA, 'prompt', 'still rejected'),
    ).rejects.toThrow(/Invalid workspace input history file/);
    await expect(fs.readFile(filePath, 'utf8')).resolves.toBe(invalidV2);
  });

  it('reports append failure only to the caller and later recovers', async () => {
    const filePath = getWorkspaceInputHistoryFilePath(workspaceA, 'prompt');
    await fs.mkdir(filePath, { recursive: true });
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', listener);
    try {
      await expect(
        appendWorkspaceInputHistory(workspaceA, 'prompt', 'first'),
      ).rejects.toThrow();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);

      await fs.rmdir(filePath);
      await appendWorkspaceInputHistory(workspaceA, 'prompt', 'recovered');
      expect(
        (await readWorkspaceInputHistory(workspaceA, 'prompt')).entries,
      ).toEqual(['recovered']);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });

  it('extracts submittedPrompt first and falls back to a leading text block', () => {
    expect(
      extractPromptHistoryText(
        [{ type: 'text', text: 'expanded file contents' }],
        '  check @src/app.ts  ',
      ),
    ).toBe('check @src/app.ts');

    expect(
      extractPromptHistoryText([
        { type: 'image', data: 'abc' },
        { type: 'text', text: 'line one' },
        { type: 'text', text: 'line two' },
      ]),
    ).toBeUndefined();

    expect(extractPromptHistoryText([{ type: 'image', data: 'abc' }])).toBe(
      undefined,
    );
  });

  it('ignores later @-imported text blocks when submittedPrompt is absent', () => {
    expect(
      extractPromptHistoryText([
        { type: 'text', text: 'check @src/app.ts' },
        {
          type: 'text',
          text: 'src/app.ts:\n  1 export const app = () => {};',
        },
      ]),
    ).toBe('check @src/app.ts');

    expect(
      extractPromptHistoryText([
        { type: 'text', text: '   ' },
        { type: 'text', text: 'imported file contents' },
      ]),
    ).toBeUndefined();

    // A non-text lead-in means there is no user-typed text to record, even
    // when a later text block holds imported content.
    expect(
      extractPromptHistoryText([
        { type: 'image', data: 'abc' },
        { type: 'text', text: 'src/app.ts:\n  1 export const app = ...' },
      ]),
    ).toBeUndefined();
  });

  it('tracks count and lastUsedAt across repeated appends and protects frequent and pinned items from eviction', async () => {
    const baseTime = 1_765_350_000_000;
    const first = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      'frequent-cmd',
      baseTime,
    );
    const repeat = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      'frequent-cmd',
      baseTime + 1000,
    );
    expect(repeat?.items).toEqual([
      { text: 'frequent-cmd', count: 2, lastUsedAt: baseTime + 1000 },
    ]);
    expect(repeat?.revision).not.toBe(first?.revision);

    for (let i = 0; i < 4; i++) {
      await appendWorkspaceInputHistory(
        workspaceA,
        'prompt',
        'frequent-cmd',
        baseTime + 2000 + i * 1000,
      );
    }
    await setWorkspaceInputHistoryPinned(
      workspaceA,
      'pinned-cmd',
      true,
      baseTime + 7000,
    );

    for (let i = 1; i <= MAX_WORKSPACE_INPUT_HISTORY_ENTRIES; i++) {
      await appendWorkspaceInputHistory(
        workspaceA,
        'prompt',
        `oneoff-${i}`,
        baseTime + 10_000 + i * 100,
      );
    }

    const snap = await readWorkspaceInputHistory(workspaceA, 'prompt');
    expect(snap.entries).toContain('frequent-cmd');
    expect(snap.entries).toContain('pinned-cmd');
    expect(snap.entries).not.toContain('oneoff-1');
    expect(snap.items?.find((i) => i.text === 'frequent-cmd')?.count).toBe(6);
    expect(snap.items?.find((i) => i.text === 'pinned-cmd')?.pinned).toBe(true);
    // 100 regular (including frequent-cmd) + 1 pinned = 101 total items.
    expect(snap.items).toHaveLength(MAX_WORKSPACE_INPUT_HISTORY_ENTRIES + 1);
  });

  it('migrates legacy v1 string[] prompt history on read and preserves order', async () => {
    const filePath = getWorkspaceInputHistoryFilePath(workspaceA, 'prompt');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      JSON.stringify(['legacy-a', 'legacy-b']),
      'utf8',
    );

    const read = await readWorkspaceInputHistory(workspaceA, 'prompt');
    expect(read.entries).toEqual(['legacy-a', 'legacy-b']);
    expect(read.items).toEqual([
      { text: 'legacy-a', count: 1, lastUsedAt: 0 },
      { text: 'legacy-b', count: 1, lastUsedAt: 0 },
    ]);

    const afterAppend = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      'legacy-a',
      1_765_350_000_000,
    );
    expect(afterAppend?.entries).toEqual(['legacy-b', 'legacy-a']);
    // A migrated entry carries `lastUsedAt === 0` (no timestamp was ever
    // recorded), so its first stamped submission counts as 1 — the same count
    // the browser client computes for a legacy entry's first push.
    expect(afterAppend?.items).toEqual([
      { text: 'legacy-b', count: 1, lastUsedAt: 0 },
      { text: 'legacy-a', count: 1, lastUsedAt: 1_765_350_000_000 },
    ]);
  });

  it('pins, unpins, and deletes prompt history entries idempotently without creating files on no-op', async () => {
    const filePath = getWorkspaceInputHistoryFilePath(workspaceA, 'prompt');
    const unpinMissing = await setWorkspaceInputHistoryPinned(
      workspaceA,
      'missing',
      false,
    );
    expect(unpinMissing?.entries).toEqual([]);
    const deleteMissing = await deleteWorkspaceInputHistoryEntry(
      workspaceA,
      'missing',
    );
    expect(deleteMissing?.entries).toEqual([]);
    await expect(fs.access(filePath)).rejects.toThrow();

    await appendWorkspaceInputHistory(workspaceA, 'prompt', 'alpha', 1000);
    await appendWorkspaceInputHistory(workspaceA, 'prompt', 'beta', 2000);
    const pinned = await setWorkspaceInputHistoryPinned(
      workspaceA,
      'alpha',
      true,
      3000,
    );
    expect(pinned?.items).toEqual([
      {
        text: 'alpha',
        count: 1,
        lastUsedAt: 1000,
        pinned: true,
        pinnedAt: 3000,
      },
      { text: 'beta', count: 1, lastUsedAt: 2000 },
    ]);

    const unpinned = await setWorkspaceInputHistoryPinned(
      workspaceA,
      'alpha',
      false,
      4000,
    );
    expect(unpinned?.items).toEqual([
      { text: 'alpha', count: 1, lastUsedAt: 1000 },
      { text: 'beta', count: 1, lastUsedAt: 2000 },
    ]);
    expect(unpinned?.revision).not.toBe(pinned?.revision);

    const deleted = await deleteWorkspaceInputHistoryEntry(workspaceA, 'alpha');
    expect(deleted?.entries).toEqual(['beta']);
    expect(deleted?.items).toEqual([
      { text: 'beta', count: 1, lastUsedAt: 2000 },
    ]);
  });

  it('deduplicates an immediate client echo after a session prompt write while counting genuine repeats', async () => {
    const t0 = 1_765_350_000_000;
    const fromSession = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      '/review --effort high',
      t0,
      'session',
    );
    expect(fromSession?.items).toEqual([
      { text: '/review --effort high', count: 1, lastUsedAt: t0 },
    ]);

    // Immediate client echo (e.g. Web Shell recordSlashHistory after prompt admission)
    // must consume the one-shot echo slot without incrementing count.
    const echo = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      '/review --effort high',
      t0 + 250,
      'client',
    );
    expect(echo?.items).toEqual([
      { text: '/review --effort high', count: 1, lastUsedAt: t0 },
    ]);

    // A second genuine client-only submission (echo slot already consumed) increments count.
    const secondClient = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      '/review --effort high',
      t0 + 500,
      'client',
    );
    expect(secondClient?.items).toEqual([
      { text: '/review --effort high', count: 2, lastUsedAt: t0 + 500 },
    ]);

    // Consecutive client-only local slash commands (no prior session write) count every time.
    await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      '/theme dark',
      t0 + 1000,
      'client',
    );
    const localRepeat = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      '/theme dark',
      t0 + 1200,
      'client',
    );
    expect(
      localRepeat?.items?.find((i) => i.text === '/theme dark')?.count,
    ).toBe(2);

    // Intervening prompt must not evict an in-flight client echo for an earlier slash command.
    await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      '/verify-pr 123',
      t0 + 2000,
      'session',
    );
    await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      'follow-up prompt',
      t0 + 2100,
      'session',
    );
    const delayedEcho = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      '/verify-pr 123',
      t0 + 2300,
      'client',
    );
    expect(
      delayedEcho?.items?.find((i) => i.text === '/verify-pr 123')?.count,
    ).toBe(1);
    expect(delayedEcho?.entries[delayedEcho.entries.length - 1]).toBe(
      'follow-up prompt',
    );

    // Opposite arrival order: client posts before session prompt lands -> still counted once.
    await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      '/autofix-pr --watch',
      t0 + 3000,
      'client',
    );
    const sessionFollow = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      '/autofix-pr --watch',
      t0 + 3100,
      'session',
    );
    expect(
      sessionFollow?.items?.find((i) => i.text === '/autofix-pr --watch')
        ?.count,
    ).toBe(1);
  });

  it('drops expired echo tokens for idle workspaces instead of retaining their prompt text', async () => {
    const t0 = 1_765_350_000_000;
    const idleWorkspaces = [workspaceA, workspaceB];
    for (const [i, ws] of idleWorkspaces.entries()) {
      await appendWorkspaceInputHistory(
        ws,
        'prompt',
        `idle prompt ${i}`,
        t0,
        'session',
      );
    }
    expect(getPendingInputHistoryEchoPathCountForTesting()).toBe(
      idleWorkspaces.length,
    );

    // A later append on an unrelated workspace must sweep the expired idle
    // entries; otherwise their prompt text lives as long as the daemon does.
    const laterWorkspace = path.join(scratch, 'workspace-later');
    await fs.mkdir(laterWorkspace, { recursive: true });
    await appendWorkspaceInputHistory(
      laterWorkspace,
      'prompt',
      'later prompt',
      t0 + 60_000,
      'session',
    );
    expect(getPendingInputHistoryEchoPathCountForTesting()).toBe(1);

    // Sweeping must not weaken dedupe for the still-active workspace.
    const echo = await appendWorkspaceInputHistory(
      laterWorkspace,
      'prompt',
      'later prompt',
      t0 + 60_500,
      'client',
    );
    expect(echo?.items?.find((i) => i.text === 'later prompt')?.count).toBe(1);
    expect(getPendingInputHistoryEchoPathCountForTesting()).toBe(0);
  });

  it('keeps the 5000 ms echo boundary inclusive and increments at 5001 ms', async () => {
    const t0 = 1_765_350_000_000;
    await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      '/boundary-exact',
      t0,
      'session',
    );
    const atBoundary = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      '/boundary-exact',
      t0 + 5_000,
      'client',
    );
    expect(
      atBoundary?.items?.find((i) => i.text === '/boundary-exact')?.count,
    ).toBe(1);

    await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      '/boundary-expired',
      t0 + 10_000,
      'session',
    );
    const pastBoundary = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      '/boundary-expired',
      t0 + 15_001,
      'client',
    );
    expect(
      pastBoundary?.items?.find((i) => i.text === '/boundary-expired')?.count,
    ).toBe(2);
  });

  it('preserves pinned and pinnedAt when re-appending a pinned prompt', async () => {
    const t0 = 1_765_350_000_000;
    await appendWorkspaceInputHistory(workspaceA, 'prompt', 'keep-pin', t0);
    await setWorkspaceInputHistoryPinned(
      workspaceA,
      'keep-pin',
      true,
      t0 + 1_000,
    );

    const afterRepeat = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      'keep-pin',
      t0 + 2_000,
    );
    expect(afterRepeat?.items).toEqual([
      {
        text: 'keep-pin',
        count: 2,
        lastUsedAt: t0 + 2_000,
        pinned: true,
        pinnedAt: t0 + 1_000,
      },
    ]);
  });

  it('absorbs a trailing client echo after a cross-device delete instead of resurrecting the entry', async () => {
    const t0 = 1_765_350_000_000;
    await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      '/in-flight-cmd',
      t0,
      'session',
    );
    const afterDelete = await deleteWorkspaceInputHistoryEntry(
      workspaceA,
      '/in-flight-cmd',
      t0 + 100,
    );
    expect(afterDelete?.entries).toEqual([]);

    // The trailing client POST leg from the same send lands 200 ms later; it
    // must consume the in-flight session echo token without re-creating `/in-flight-cmd`.
    const afterLateClient = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      '/in-flight-cmd',
      t0 + 300,
      'client',
    );
    expect(afterLateClient?.entries).toEqual([]);
    expect(afterLateClient?.items).toEqual([]);

    // A genuinely new send afterwards still records cleanly with count 1.
    const freshSend = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      '/in-flight-cmd',
      t0 + 600,
      'session',
    );
    expect(freshSend?.items).toEqual([
      { text: '/in-flight-cmd', count: 1, lastUsedAt: t0 + 600 },
    ]);
  });

  it('keeps an old pinned prompt when unpinning at the 100-entry regular cap without stamping it newest', async () => {
    const t0 = 1_765_350_000_000;
    await appendWorkspaceInputHistory(workspaceA, 'prompt', 'old-pinned', t0);
    await setWorkspaceInputHistoryPinned(
      workspaceA,
      'old-pinned',
      true,
      t0 + 10,
    );
    for (let i = 1; i <= MAX_WORKSPACE_INPUT_HISTORY_ENTRIES; i++) {
      await appendWorkspaceInputHistory(
        workspaceA,
        'prompt',
        `newer-${i}`,
        t0 + 1000 + i * 100,
      );
    }

    const afterUnpin = await setWorkspaceInputHistoryPinned(
      workspaceA,
      'old-pinned',
      false,
      t0 + 50_000,
    );
    expect(afterUnpin?.entries).toHaveLength(
      MAX_WORKSPACE_INPUT_HISTORY_ENTRIES,
    );
    expect(afterUnpin?.entries).toContain('old-pinned');
    expect(afterUnpin?.entries[afterUnpin.entries.length - 1]).toBe(
      `newer-${MAX_WORKSPACE_INPUT_HISTORY_ENTRIES}`,
    );
    const onDisk = await readWorkspaceInputHistory(workspaceA, 'prompt');
    expect(onDisk.entries).toContain('old-pinned');
    expect(onDisk.items?.find((i) => i.text === 'old-pinned')?.pinned).toBe(
      undefined,
    );
  });

  it('keeps an unpinned entry ahead of equally unstamped peers so the authoritative snapshot does not re-invert the client demotion', async () => {
    const filePath = getWorkspaceInputHistoryFilePath(workspaceA, 'prompt');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      JSON.stringify(['alpha', 'beta', 'gamma']),
      'utf8',
    );
    const t0 = 1_765_350_000_000;
    await setWorkspaceInputHistoryPinned(workspaceA, 'alpha', true, t0);

    const afterUnpin = await setWorkspaceInputHistoryPinned(
      workspaceA,
      'alpha',
      false,
      t0 + 1000,
    );
    expect(afterUnpin?.entries).toEqual(['alpha', 'beta', 'gamma']);
    const onDisk = await readWorkspaceInputHistory(workspaceA, 'prompt');
    expect(onDisk.entries).toEqual(['alpha', 'beta', 'gamma']);
    expect(onDisk.items?.every((item) => item.lastUsedAt === 0)).toBe(true);
  });

  it('keeps the newest entry at the tail when pinning and unpinning it in an all-unstamped history', async () => {
    const filePath = getWorkspaceInputHistoryFilePath(workspaceA, 'prompt');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      JSON.stringify(['alpha', 'beta', 'gamma']),
      'utf8',
    );
    const t0 = 1_765_350_000_000;
    await setWorkspaceInputHistoryPinned(workspaceA, 'gamma', true, t0);

    const afterUnpin = await setWorkspaceInputHistoryPinned(
      workspaceA,
      'gamma',
      false,
      t0 + 1000,
    );
    // `gamma` was the newest recall before it was pinned and must stay there.
    expect(afterUnpin?.entries).toEqual(['alpha', 'beta', 'gamma']);
    const onDisk = await readWorkspaceInputHistory(workspaceA, 'prompt');
    expect(onDisk.entries).toEqual(['alpha', 'beta', 'gamma']);
    expect(onDisk.items?.every((item) => item.lastUsedAt === 0)).toBe(true);
  });

  it('inserts a prompt pinned while absent at the oldest end instead of the newest tail', async () => {
    const filePath = getWorkspaceInputHistoryFilePath(workspaceA, 'prompt');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, JSON.stringify(['alpha', 'beta']), 'utf8');

    const pinned = await setWorkspaceInputHistoryPinned(
      workspaceA,
      'never-sent',
      true,
      1_765_350_000_000,
    );
    expect(pinned?.entries).toEqual(['never-sent', 'alpha', 'beta']);

    const unpinned = await setWorkspaceInputHistoryPinned(
      workspaceA,
      'never-sent',
      false,
      1_765_350_001_000,
    );
    expect(unpinned?.entries).toEqual(['never-sent', 'alpha', 'beta']);
  });

  it('records count 1 on the first genuine append after pinning an unstored prompt, and leaves count flat when recordUsage is false', async () => {
    const t0 = 1_765_350_000_000;
    await setWorkspaceInputHistoryPinned(
      workspaceA,
      'pinned-before-send',
      true,
      t0,
    );
    const firstSend = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      'pinned-before-send',
      t0 + 1000,
      'session',
    );
    expect(firstSend?.items).toEqual([
      {
        text: 'pinned-before-send',
        count: 1,
        lastUsedAt: t0 + 1000,
        pinned: true,
        pinnedAt: t0,
      },
    ]);

    await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      'draft-only',
      t0 + 2000,
      'client',
      false,
    );
    const secondDraft = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      'draft-only',
      t0 + 3000,
      'client',
      false,
    );
    expect(secondDraft?.items?.find((i) => i.text === 'draft-only')).toEqual({
      text: 'draft-only',
      count: 1,
      lastUsedAt: 0,
    });

    // The unpinned draft-preserved entry must also count its first genuine
    // submission as 1, then increment normally from there.
    const draftFirstSend = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      'draft-only',
      t0 + 4000,
      'client',
    );
    const firstSendItem = draftFirstSend?.items?.find(
      (i) => i.text === 'draft-only',
    );
    expect(firstSendItem).toEqual({
      text: 'draft-only',
      count: 1,
      lastUsedAt: t0 + 4000,
    });
    const draftSecondSend = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      'draft-only',
      t0 + 5000,
      'client',
    );
    const secondSendItem = draftSecondSend?.items?.find(
      (i) => i.text === 'draft-only',
    );
    expect(secondSendItem).toEqual({
      text: 'draft-only',
      count: 2,
      lastUsedAt: t0 + 5000,
    });

    // Draft preservation records no echo: an opposite-source session leg must
    // still stamp the first genuine send after two draft writes.
    for (const draftTime of [t0 + 1000, t0 + 2000]) {
      await appendWorkspaceInputHistory(
        workspaceA,
        'prompt',
        'echo-draft',
        draftTime,
        'client',
        false,
      );
    }
    const sessionFirstSend = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      'echo-draft',
      t0 + 2500,
      'session',
    );
    expect(
      sessionFirstSend?.items?.find((i) => i.text === 'echo-draft'),
    ).toEqual({ text: 'echo-draft', count: 1, lastUsedAt: t0 + 2500 });
    const sessionSecondSend = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      'echo-draft',
      t0 + 6000,
      'session',
    );
    expect(
      sessionSecondSend?.items?.find((i) => i.text === 'echo-draft'),
    ).toEqual({ text: 'echo-draft', count: 2, lastUsedAt: t0 + 6000 });
  });

  it('increments an unstamped entry that already carries count above 1 instead of resetting it', async () => {
    const filePath = getWorkspaceInputHistoryFilePath(workspaceA, 'prompt');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      JSON.stringify({
        version: 2,
        items: [{ text: 'unstamped-frequent', count: 3, lastUsedAt: 0 }],
      }),
      'utf8',
    );

    const sent = await appendWorkspaceInputHistory(
      workspaceA,
      'prompt',
      'unstamped-frequent',
      1_765_350_000_000,
      'client',
    );
    expect(sent?.items).toEqual([
      {
        text: 'unstamped-frequent',
        count: 4,
        lastUsedAt: 1_765_350_000_000,
      },
    ]);
  });
});
