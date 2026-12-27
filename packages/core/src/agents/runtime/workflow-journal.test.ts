/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { constants as fsConstants, promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { createServer } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { Storage } from '../../config/storage.js';
import {
  resetDebugLoggingState,
  runWithDebugLogSession,
} from '../../utils/debugLogger.js';
import {
  canonicalizeAgentOpts,
  deriveAgentKey,
  deriveArgsSeed,
  buildReplay,
  WorkflowJournal,
  WorkflowJournalWriteError,
  JOURNAL_KEY_VERSION,
  type JournalEntry,
} from './workflow-journal.js';
import { runFallbackReader } from '../__tests__/workflow-no-follow-harness.js';

describe('canonicalizeAgentOpts', () => {
  it('keeps only dispatch-affecting opts', () => {
    const c = canonicalizeAgentOpts({
      label: 'ignored',
      phase: 'ignored',
      stallMs: 1234,
      model: 'm1',
      agentType: 'a1',
    });
    expect(c).toBe(JSON.stringify({ agentType: 'a1', model: 'm1' }));
  });

  // The same prompt run against two worktrees is two different questions.
  // Projecting workingDir away would let a resume that changed only the
  // directory replay the previous tree's answers as if they were this one's.
  it('keeps workingDir, so a resume cannot hit across directories', () => {
    const a = deriveAgentKey('', 'review it', {
      workingDir: '.qwen/tmp/review-pr-1',
    });
    const b = deriveAgentKey('', 'review it', {
      workingDir: '.qwen/tmp/review-pr-2',
    });
    expect(canonicalizeAgentOpts({ workingDir: 'wt' })).toBe(
      JSON.stringify({ workingDir: 'wt' }),
    );
    expect(a).not.toBe(b);
    // Symmetric HIT direction: the same workingDir must derive the SAME key,
    // or resumeFromRunId silently misses the journal and re-spends every
    // dispatch of a workingDir-using workflow.
    expect(
      deriveAgentKey('', 'review it', {
        workingDir: '.qwen/tmp/review-pr-1',
      }),
    ).toBe(
      deriveAgentKey('', 'review it', {
        workingDir: '.qwen/tmp/review-pr-1',
      }),
    );
  });

  it('sorts object keys deeply so reordered schemas hash the same', () => {
    const a = canonicalizeAgentOpts({
      schema: { type: 'object', properties: { b: 1, a: 2 } },
    });
    const b = canonicalizeAgentOpts({
      schema: { properties: { a: 2, b: 1 }, type: 'object' },
    });
    expect(a).toBe(b);
  });

  it('drops function-valued opts', () => {
    const c = canonicalizeAgentOpts({
      model: 'm',
      // A function is structurally an `object`, so this needs no type
      // suppression — the test asserts the *runtime* strip of callable values.
      schema: () => {},
    });
    expect(c).toBe(JSON.stringify({ model: 'm' }));
  });

  it('empty opts → {}', () => {
    expect(canonicalizeAgentOpts({})).toBe('{}');
  });
});

describe('deriveAgentKey', () => {
  it('is deterministic for the same inputs', () => {
    const k1 = deriveAgentKey('', 'do x', { model: 'm' });
    const k2 = deriveAgentKey('', 'do x', { model: 'm' });
    expect(k1).toBe(k2);
    expect(k1).toMatch(new RegExp(`^${JOURNAL_KEY_VERSION}:[0-9a-f]{64}$`));
  });

  it('changes when the prompt changes', () => {
    expect(deriveAgentKey('', 'a', {})).not.toBe(deriveAgentKey('', 'b', {}));
  });

  it('changes when an opt changes', () => {
    expect(deriveAgentKey('', 'x', { model: 'm1' })).not.toBe(
      deriveAgentKey('', 'x', { model: 'm2' }),
    );
  });

  it('does NOT change when only a cosmetic opt (label) changes', () => {
    expect(deriveAgentKey('', 'x', { label: 'a' })).toBe(
      deriveAgentKey('', 'x', { label: 'b' }),
    );
  });

  it('changes when the prefix hash changes (chaining)', () => {
    expect(deriveAgentKey('prefA', 'x', {})).not.toBe(
      deriveAgentKey('prefB', 'x', {}),
    );
  });
});

describe('buildReplay', () => {
  it.each(['started', 'failed'] as const)(
    'invalidates old success on %s',
    (type) => {
      const replay = buildReplay([
        { type: 'result', key: 'k', agentId: '1', result: 'stale' },
        { type, key: 'k', agentId: '1' },
      ]);
      expect(replay.results.has('k')).toBe(false);
    },
  );

  it('clears failure on a later successful null result', () => {
    const replay = buildReplay([
      { type: 'failed', key: 'k', agentId: '1' },
      { type: 'result', key: 'k', agentId: '1', result: null },
    ]);
    expect(replay.failed.has('k')).toBe(false);
    expect(replay.results.get('k')?.result).toBeNull();
  });

  it('results last-write-wins; started entries accumulate', () => {
    const entries: JournalEntry[] = [
      { type: 'started', key: 'k1', agentId: '1' },
      { type: 'result', key: 'k1', agentId: '1', result: 'first' },
      { type: 'started', key: 'k1', agentId: '2' }, // respawn
      { type: 'result', key: 'k1', agentId: '2', result: 'second' },
      { type: 'started', key: 'k2', agentId: '3' },
    ];
    const replay = buildReplay(entries);
    expect(replay.results.get('k1')?.result).toBe('second');
    expect(replay.started.get('k1')).toHaveLength(2);
    expect(replay.started.get('k2')).toHaveLength(1);
    expect(replay.results.has('k2')).toBe(false); // started but never resulted
    expect(replay.failed.size).toBe(0);
  });

  // The record that separates "this agent failed" from "the run stopped with
  // this agent in flight". Both leave a `started` with no `result`; only the
  // first leaves a `failed`.
  it('uses the latest attempt to classify a key while retaining its result', () => {
    const entries: JournalEntry[] = [
      { type: 'started', key: 'k1', agentId: '1' },
      { type: 'failed', key: 'k1', agentId: '1' },
      { type: 'started', key: 'k1', agentId: '2' }, // retried on a resume
      { type: 'result', key: 'k1', agentId: '2', result: 'recovered' },
      { type: 'started', key: 'k2', agentId: '3' },
      { type: 'failed', key: 'k2', agentId: '3' },
    ];
    const replay = buildReplay(entries);
    // A later start supersedes the earlier failure classification. That
    // attempt can succeed or remain interrupted, but it is no longer the
    // failed attempt represented by the older record.
    expect(replay.results.get('k1')?.result).toBe('recovered');
    expect(replay.failed.has('k1')).toBe(false);
    expect(replay.failed.has('k2')).toBe(true);
    expect(replay.results.has('k2')).toBe(false);
  });

  // A journal written by a newer build must not break this one: unknown
  // records are ignored, and everything else in the file still replays.
  it('skips entry types it does not know', () => {
    const entries = [
      { type: 'started', key: 'k1', agentId: '1' },
      { type: 'from-the-future', key: 'k1', agentId: '1' },
      { type: 'result', key: 'k1', agentId: '1', result: 'ok' },
    ] as unknown as JournalEntry[];
    const replay = buildReplay(entries);
    expect(replay.results.get('k1')?.result).toBe('ok');
    expect(replay.started.get('k1')).toHaveLength(1);
    expect(replay.failed.size).toBe(0);
  });
});

describe('WorkflowJournal', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-journal-'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function loadedReplay(journal: WorkflowJournal) {
    const loaded = await journal.load();
    if (loaded.kind !== 'loaded') {
      throw new Error(`expected a loaded journal, got ${loaded.kind}`);
    }
    return loaded.replay;
  }

  it('retains only prefix results and preserves all other records in order', async () => {
    const journalPath = path.join(dir, 'journal.jsonl');
    const records = [
      { type: 'launched', version: 1 },
      {
        type: 'source',
        version: 1,
        sourceRef: { id: 'demo', revision: 'abc' },
      },
      { type: 'started', key: 'a', agentId: '1' },
      { type: 'result', key: 'a', agentId: '1', result: null },
      { type: 'result', key: 'b', agentId: '2', result: 'old' },
      { type: 'future', payload: { retained: true } },
      { type: 'failed', key: 'b', agentId: '2' },
      { type: 'result', key: 'b', agentId: '2', result: 'older branch' },
    ];
    await fs.writeFile(
      journalPath,
      records.map((r) => JSON.stringify(r)).join('\n') + '\n',
    );
    const journal = new WorkflowJournal(journalPath, dir);
    await journal.retainReplayPrefix(new Set(['a']));
    const retained = (await fs.readFile(journalPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(retained).toEqual(
      records.filter((r) => r.type !== 'result' || r.key === 'a'),
    );
    expect(
      (await loadedReplay(new WorkflowJournal(journalPath, dir))).results.get(
        'a',
      )?.result,
    ).toBeNull();
    // The old reader also cannot find a removed suffix result.
    expect(
      retained.filter((r) => r.type === 'result').map((r) => r.key),
    ).toEqual(['a']);
    if (process.platform !== 'win32')
      expect((await fs.stat(journalPath)).mode & 0o777).toBe(0o600);
    expect(await fs.readdir(dir)).toEqual(['journal.jsonl']);
  });

  it('preserves an identity refusal and run-failure routing through prefix invalidation', async () => {
    const runDir = path.join(dir, 'wf_e0e1');
    const journalPath = path.join(runDir, 'journal.jsonl');
    await fs.mkdir(runDir, { recursive: true });
    const original = JSON.stringify({ type: 'launched', version: 1 }) + '\n';
    await fs.writeFile(journalPath, original, 'utf8');
    const result = await runFallbackReader({
      kind: 'journal',
      file: journalPath,
      runId: 'wf_e0e1',
      storageDir: dir,
      inodeZero: true,
    });
    const failure = result.value as {
      name: string;
      message: string;
      causeCode: string;
      wfRunFailure: boolean;
    };
    expect(failure).toMatchObject({
      name: 'WorkflowJournalWriteError',
      causeCode: 'EUNVERIFIABLE',
      wfRunFailure: true,
    });
    expect(failure.message).toContain('cannot be read safely for replay');
    expect(failure.message).toContain('Do not retry.');
    expect(failure.message).not.toContain('Check storage and retry.');
    expect(await fs.readFile(journalPath, 'utf8')).toBe(original);
  });

  it('classifies permanent identity failures separately from transient storage errors', () => {
    for (const code of ['EUNVERIFIABLE', 'ELOOP', 'ENXIO']) {
      const cause = Object.assign(new Error(`identity refusal: ${code}`), {
        code,
      });
      const failure = new WorkflowJournalWriteError(cause);
      expect(failure.message).toContain('cannot be read safely for replay');
      expect(failure.message).toContain('Do not retry.');
      expect(failure.message).not.toContain('Check storage and retry.');
      expect(failure.cause).toBe(cause);
      expect(failure.__wfRunFailure).toBe(true);
    }
    const diskError = Object.assign(new Error('simulated storage failure'), {
      code: 'EIO',
    });
    const failure = new WorkflowJournalWriteError(diskError);
    expect(failure.message).toContain('Check storage and retry.');
    expect(failure.cause).toBe(diskError);
    expect(failure.__wfRunFailure).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'does not advise retry when prefix retention finds a non-file journal',
    async () => {
      const journalPath = path.join(dir, 'journal.jsonl');
      execFileSync('mkfifo', [journalPath]);
      const journal = new WorkflowJournal(journalPath, dir);
      let thrown: unknown;
      try {
        await journal.retainReplayPrefix(new Set());
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(WorkflowJournalWriteError);
      const failure = thrown as WorkflowJournalWriteError;
      expect(failure.message).toContain('cannot be read safely for replay');
      expect(failure.message).not.toContain('Check storage and retry.');
      expect(failure.cause).toBeInstanceOf(Error);
      expect(failure.__wfRunFailure).toBe(true);
      expect((await fs.lstat(journalPath)).isFIFO()).toBe(true);
    },
  );

  it('serializes append, prefix retention and subsequent append; freezes the prefix', async () => {
    const journal = new WorkflowJournal(path.join(dir, 'journal.jsonl'), dir);
    const first = journal.append({
      type: 'result',
      key: 'a',
      agentId: '1',
      result: 'old',
    });
    const keys = new Set<string>();
    const barrier = journal.retainReplayPrefix(keys);
    keys.add('a');
    const last = journal.append({
      type: 'result',
      key: 'b',
      agentId: '2',
      result: 'new',
    });
    await journal.drain();
    await Promise.all([first, barrier, last]);
    expect([...(await loadedReplay(journal)).results.keys()]).toEqual(['b']);
  });

  it.each([
    '{"type":"result","key":"a"',
    '{"type":"launched","version":1}\ngarbage\n',
    '{"type":"result","key":"a","agentId":"1"}\n',
    '{"type":"started","key":1,"agentId":"1"}\n',
    'null\n',
  ])('refuses incomplete or invalid journal content: %s', async (content) => {
    const journalPath = path.join(dir, 'journal.jsonl');
    await fs.writeFile(journalPath, content);
    const journal = new WorkflowJournal(journalPath, dir);
    expect((await journal.load()).kind).toBe('unreadable');
    await expect(journal.retainReplayPrefix(new Set())).rejects.toMatchObject({
      __wfRunFailure: true,
    });
    expect(await fs.readFile(journalPath, 'utf8')).toBe(content);
  });

  it('accepts completely recovered glued records', async () => {
    const journalPath = path.join(dir, 'journal.jsonl');
    await fs.writeFile(
      journalPath,
      '{"type":"started","key":"a","agentId":"1"}{"type":"result","key":"a","agentId":"1","result":null}',
    );
    const journal = new WorkflowJournal(journalPath, dir);
    expect((await loadedReplay(journal)).results.get('a')?.result).toBeNull();
    await journal.retainReplayPrefix(new Set(['a']));
    expect((await loadedReplay(journal)).results.size).toBe(1);
  });

  it('does not interpret disappearance after stat as an empty replay', async () => {
    const journalPath = path.join(dir, 'journal.jsonl');
    await fs.writeFile(journalPath, '');
    // The old path read and the guarded open must observe the same disappearance.
    vi.spyOn(fs, 'readFile').mockRejectedValueOnce(
      Object.assign(new Error('gone'), { code: 'ENOENT' }),
    );
    vi.spyOn(fs, 'open').mockRejectedValueOnce(
      Object.assign(new Error('gone'), { code: 'ENOENT' }),
    );
    expect((await new WorkflowJournal(journalPath, dir).load()).kind).toBe(
      'unreadable',
    );
    expect(fs.open).toHaveBeenCalledExactlyOnceWith(
      journalPath,
      expect.any(Number),
    );
  });

  it.each(['EIO', 'EXDEV'])(
    'does not fall back after rename failure %s and poisons queued writes',
    async (code) => {
      const journalPath = path.join(dir, 'journal.jsonl');
      const original =
        '{"type":"result","key":"b","agentId":"1","result":"old"}\n';
      await fs.writeFile(journalPath, original);
      const journal = new WorkflowJournal(journalPath, dir);
      vi.spyOn(fs, 'rename').mockRejectedValueOnce(
        Object.assign(new Error('rename failed'), { code }),
      );
      const barrier = journal.retainReplayPrefix(new Set());
      const append = journal.append({
        type: 'started',
        key: 'a',
        agentId: '1',
      });
      const [failure, queued] = await Promise.allSettled([barrier, append]);
      expect(failure).toMatchObject({
        status: 'rejected',
        reason: { __wfRunFailure: true },
      });
      expect(queued).toEqual(failure);
      await expect(
        journal.append({ type: 'failed', key: 'a', agentId: '1' }),
      ).rejects.toMatchObject({ __wfRunFailure: true });
      expect(await fs.readFile(journalPath, 'utf8')).toBe(original);
      expect(await fs.readdir(dir)).toEqual(['journal.jsonl']);
      vi.restoreAllMocks();
      await new WorkflowJournal(journalPath, dir).retainReplayPrefix(new Set());
      expect(
        (await loadedReplay(new WorkflowJournal(journalPath, dir))).results
          .size,
      ).toBe(0);
    },
  );

  it.each(['writeFile', 'sync'] as const)(
    'preserves the original on temporary file %s failure',
    async (method) => {
      const journalPath = path.join(dir, 'journal.jsonl');
      const original =
        '{"type":"result","key":"a","agentId":"1","result":"old"}\n';
      await fs.writeFile(journalPath, original);
      const open = fs.open.bind(fs);
      vi.spyOn(fs, 'open').mockImplementation(async (filePath, flags, mode) => {
        const file = await open(filePath, flags, mode);
        vi.spyOn(file, method).mockRejectedValueOnce(
          new Error(`injected ${method} failure`),
        );
        return file;
      });
      const journal = new WorkflowJournal(journalPath, dir);
      await expect(journal.retainReplayPrefix(new Set())).rejects.toMatchObject(
        { __wfRunFailure: true },
      );
      expect(await fs.readFile(journalPath, 'utf8')).toBe(original);
      expect(await fs.readdir(dir)).toEqual(['journal.jsonl']);
    },
  );

  it('drain and queued append wait for the replacement to finish', async () => {
    const journalPath = path.join(dir, 'journal.jsonl');
    await fs.writeFile(
      journalPath,
      '{"type":"result","key":"a","agentId":"1","result":"old"}\n',
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const reachedRename = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (from, to) => {
      entered();
      await gate;
      await rename(from, to);
    });
    const journal = new WorkflowJournal(journalPath, dir);
    const barrier = journal.retainReplayPrefix(new Set());
    const append = journal.append({
      type: 'result',
      key: 'b',
      agentId: '2',
      result: 'new',
    });
    let drained = false;
    const drain = journal.drain().then(() => {
      drained = true;
    });
    await reachedRename;
    expect(drained).toBe(false);
    expect((await loadedReplay(journal)).results.has('a')).toBe(true);
    release();
    await Promise.all([barrier, append, drain]);
    expect([...(await loadedReplay(journal)).results.keys()]).toEqual(['b']);
  });

  it.skipIf(!process.getuid || !process.geteuid)(
    'uses effective ownership when real and effective user IDs differ',
    async () => {
      const journalPath = path.join(dir, 'journal.jsonl');
      await fs.writeFile(journalPath, '{"type":"launched","version":1}\n');
      const stat = await fs.stat(journalPath);
      const posixProcess = process as NodeJS.Process & {
        getuid(): number;
        geteuid(): number;
      };
      vi.spyOn(posixProcess, 'getuid').mockReturnValue(stat.uid + 1);
      vi.spyOn(posixProcess, 'geteuid').mockReturnValue(stat.uid);
      await expect(
        new WorkflowJournal(journalPath, dir).retainReplayPrefix(new Set()),
      ).resolves.toBeUndefined();
    },
  );

  it.skipIf(!process.geteuid)(
    'refuses replacement of a journal owned by another user',
    async () => {
      const journalPath = path.join(dir, 'journal.jsonl');
      const original = '{"type":"launched","version":1}\n';
      await fs.writeFile(journalPath, original);
      const stat = await fs.stat(journalPath);
      stat.uid = (process.geteuid?.() ?? 0) + 1;
      vi.spyOn(fs, 'stat').mockResolvedValueOnce(stat);
      const journal = new WorkflowJournal(journalPath, dir);
      await expect(journal.retainReplayPrefix(new Set())).rejects.toMatchObject(
        {
          message: expect.stringContaining('Do not retry.'),
          cause: { message: 'Workflow journal is owned by another user.' },
          __wfRunFailure: true,
        },
      );
      expect(await fs.readFile(journalPath, 'utf8')).toBe(original);
      expect(await fs.readdir(dir)).toEqual(['journal.jsonl']);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses a symlinked journal without changing the target',
    async () => {
      const target = path.join(dir, 'target.jsonl');
      const original = '{"type":"launched","version":1}\n';
      await fs.writeFile(target, original);
      const journalPath = path.join(dir, 'journal.jsonl');
      await fs.symlink(target, journalPath);
      const journal = new WorkflowJournal(journalPath, dir);
      expect((await journal.load()).kind).toBe('unreadable');
      await expect(journal.retainReplayPrefix(new Set())).rejects.toMatchObject(
        {
          message: expect.stringContaining('Do not retry.'),
          cause: { message: 'Workflow journal path is symlinked.' },
          __wfRunFailure: true,
        },
      );
      expect(await fs.readFile(target, 'utf8')).toBe(original);
      expect((await fs.lstat(journalPath)).isSymbolicLink()).toBe(true);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'does not misroute a socket substitution as transient storage failure',
    async () => {
      // AF_UNIX paths are capped near 104–108 bytes; isolate the socket under
      // a short directory so a long runner TMPDIR cannot suppress bind.
      const sockDir = await fs.mkdtemp(path.join('/tmp', 'wf-s-'));
      const journalPath = path.join(sockDir, 'j.sock');
      const backup = path.join(sockDir, 'original.jsonl');
      const original = '{"type":"launched","version":1}\n';
      const server = createServer();
      let listening = false;
      try {
        await fs.writeFile(journalPath, original);
        const journal = new WorkflowJournal(journalPath, sockDir);
        expect((await journal.load()).kind).toBe('loaded');
        await fs.rename(journalPath, backup);
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(journalPath, () => {
            server.off('error', reject);
            listening = true;
            resolve();
          });
        });
        expect((await fs.lstat(journalPath)).isSocket()).toBe(true);
        await expect(journal.ensureExists()).resolves.toBe(false);
        await expect(
          journal.retainReplayPrefix(new Set()),
        ).rejects.toMatchObject({
          message: expect.stringContaining('Do not retry.'),
          cause: {
            message: `Workflow journal is not a regular file: ${journalPath}`,
          },
          __wfRunFailure: true,
        });
        expect(await fs.readFile(backup, 'utf8')).toBe(original);
      } finally {
        if (listening) {
          await new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()));
          });
        }
        await fs.rm(sockDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses a journal swapped to a symlink after the temp file is written',
    async () => {
      const journalPath = path.join(dir, 'journal.jsonl');
      const foreign = path.join(dir, 'foreign.jsonl');
      const original =
        '{"type":"result","key":"a","agentId":"1","result":"old"}\n';
      await fs.writeFile(journalPath, original);
      await fs.writeFile(foreign, 'FOREIGN_TARGET\n');
      const originalOpen = fs.open.bind(fs);
      let swapped = false;
      vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
        const handle = await originalOpen(...args);
        if (!swapped && String(args[0]).endsWith('.tmp')) {
          const originalSync = handle.sync.bind(handle);
          vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
            await originalSync();
            await fs.unlink(journalPath);
            await fs.symlink(foreign, journalPath);
            swapped = true;
          });
        }
        return handle;
      });
      const journal = new WorkflowJournal(journalPath, dir);
      await expect(journal.retainReplayPrefix(new Set())).rejects.toMatchObject(
        {
          message: expect.stringContaining('Do not retry.'),
          cause: { message: 'Workflow journal path is symlinked.' },
          __wfRunFailure: true,
        },
      );
      expect(swapped).toBe(true);
      expect(await fs.readFile(foreign, 'utf8')).toBe('FOREIGN_TARGET\n');
      expect((await fs.readdir(dir)).filter((f) => f.endsWith('.tmp'))).toEqual(
        [],
      );
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects append on a swapped FIFO without hanging and refuses a reader-backed FIFO via isFile',
    async () => {
      const journalPath = path.join(dir, 'wf_fifo', 'journal.jsonl');
      const journal = new WorkflowJournal(journalPath, dir);
      await expect(journal.ensureExists()).resolves.toBe(true);
      await fs.unlink(journalPath);
      execFileSync('mkfifo', [journalPath]);

      // No reader: O_WRONLY | O_NONBLOCK fails immediately with ENXIO.
      await expect(
        journal.append({ type: 'started', key: 'k1', agentId: '1' }),
      ).rejects.toMatchObject({
        message: expect.stringContaining('Do not retry.'),
        __wfRunFailure: true,
      });

      // With an active reader, O_WRONLY | O_NONBLOCK open succeeds so the
      // regular-file guard on the opened handle must refuse both paths.
      const reader = await fs.open(
        journalPath,
        fsConstants.O_RDONLY | fsConstants.O_NONBLOCK,
      );
      try {
        await expect(journal.ensureExists()).resolves.toBe(false);
        await expect(
          journal.append({ type: 'started', key: 'k2', agentId: '2' }),
        ).rejects.toMatchObject({
          message: expect.stringContaining('Do not retry.'),
          cause: {
            message: `Workflow journal is not a regular file: ${journalPath}`,
          },
          __wfRunFailure: true,
        });
      } finally {
        await reader.close();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects append and ensureExists when the journal is swapped to a symlink',
    async () => {
      const journalPath = path.join(dir, 'wf_link', 'journal.jsonl');
      const foreign = path.join(dir, 'foreign.jsonl');
      await fs.writeFile(foreign, 'FOREIGN\n', { mode: 0o644 });
      const journal = new WorkflowJournal(journalPath, dir);
      await expect(journal.ensureExists()).resolves.toBe(true);
      await fs.unlink(journalPath);
      await fs.symlink(foreign, journalPath);

      await expect(
        journal.append({ type: 'started', key: 'k1', agentId: '1' }),
      ).rejects.toMatchObject({
        message: expect.stringContaining('Do not retry.'),
        __wfRunFailure: true,
      });
      await expect(journal.ensureExists()).resolves.toBe(false);
      expect(await fs.readFile(foreign, 'utf8')).toBe('FOREIGN\n');
      expect((await fs.stat(foreign)).mode & 0o777).toBe(0o644);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses a mid-race symlink planted after hasSymlinkedPath on ensureExists and append',
    async () => {
      const journalPath = path.join(dir, 'wf_race', 'journal.jsonl');
      const foreign = path.join(dir, 'foreign-race.jsonl');
      await fs.writeFile(foreign, 'FOREIGN\n', { mode: 0o644 });
      const journal = new WorkflowJournal(journalPath, dir);
      await expect(journal.ensureExists()).resolves.toBe(true);

      const originalOpen = fs.open.bind(fs);
      let swapped = false;
      const openSpy = vi
        .spyOn(fs, 'open')
        .mockImplementation(async (...args) => {
          if (!swapped && String(args[0]) === journalPath) {
            swapped = true;
            await fs.unlink(journalPath);
            await fs.symlink(foreign, journalPath);
          }
          return originalOpen(...args);
        });
      try {
        await expect(journal.ensureExists()).resolves.toBe(false);
        expect(swapped).toBe(true);
        expect((await fs.stat(foreign)).mode & 0o777).toBe(0o644);

        // Reset to a regular file, then plant the symlink on the open inside append().
        await fs.unlink(journalPath);
        await fs.writeFile(journalPath, '{"type":"launched","version":1}\n');
        swapped = false;
        await expect(
          journal.append({ type: 'started', key: 'k1', agentId: '1' }),
        ).rejects.toMatchObject({
          message: expect.stringContaining('Do not retry.'),
          __wfRunFailure: true,
        });
        expect(swapped).toBe(true);
        expect(await fs.readFile(foreign, 'utf8')).toBe('FOREIGN\n');
      } finally {
        openSpy.mockRestore();
      }
    },
  );

  it('retains source validation errors without modifying the journal', async () => {
    const journalPath = path.join(dir, 'journal.jsonl');
    const original =
      '{"type":"source","version":2,"sourceRef":{"id":"demo","revision":"abc"}}\n';
    await fs.writeFile(journalPath, original);
    const journal = new WorkflowJournal(journalPath, dir);
    expect((await loadedReplay(journal)).sourceError).toBeDefined();
    await expect(journal.retainReplayPrefix(new Set())).rejects.toMatchObject({
      __wfRunFailure: true,
    });
    expect(await fs.readFile(journalPath, 'utf8')).toBe(original);
  });

  it('append then load round-trips entries', async () => {
    const j = new WorkflowJournal(path.join(dir, 'sub', 'journal.jsonl'));
    await j.append({ type: 'started', key: 'k1', agentId: '1' });
    await j.append({
      type: 'result',
      key: 'k1',
      agentId: '1',
      result: { v: 9 },
    });
    const replay = await loadedReplay(j);
    expect(replay.results.get('k1')?.result).toEqual({ v: 9 });
    expect(replay.started.get('k1')).toHaveLength(1);
  });

  it('round-trips a failed record through the file', async () => {
    const j = new WorkflowJournal(path.join(dir, 'sub', 'journal.jsonl'));
    await j.append({ type: 'started', key: 'k1', agentId: '1' });
    await j.append({ type: 'failed', key: 'k1', agentId: '1' });

    const replay = await loadedReplay(j);
    expect(replay.failed.has('k1')).toBe(true);
    expect(replay.results.has('k1')).toBe(false);
    // The record is on disk in the same one-JSON-object-per-line shape as
    // the others — this file is documented for humans to read.
    const written = await fs.readFile(
      path.join(dir, 'sub', 'journal.jsonl'),
      'utf8',
    );
    expect(
      written
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l)),
    ).toEqual([
      { type: 'started', key: 'k1', agentId: '1' },
      { type: 'failed', key: 'k1', agentId: '1' },
    ]);
  });

  it('drain waits for fire-and-forget appends', async () => {
    const j = new WorkflowJournal(path.join(dir, 'sub', 'journal.jsonl'));
    void j.append({ type: 'started', key: 'k1', agentId: '1' });
    void j.append({
      type: 'result',
      key: 'k1',
      agentId: '1',
      result: 'done',
    });

    await j.drain();

    const replay = await loadedReplay(j);
    expect(replay.started.get('k1')).toHaveLength(1);
    expect(replay.results.get('k1')?.result).toBe('done');
  });

  // A resume has to tell these three apart: an empty journal belongs to a run
  // with nothing cached yet, a missing one leaves nothing to resume, and an
  // unreadable one must not pass for either.
  it('reports a missing file as missing, not as an empty replay', async () => {
    const j = new WorkflowJournal(path.join(dir, 'nope.jsonl'));
    await expect(j.load()).resolves.toEqual({ kind: 'missing' });
  });

  it('loads a file that exists and holds no entries', async () => {
    const j = new WorkflowJournal(path.join(dir, 'sub', 'journal.jsonl'));
    expect(await j.ensureExists()).toBe(true);
    const replay = await loadedReplay(j);
    expect(replay.results.size).toBe(0);
    expect(replay.started.size).toBe(0);
    expect(replay.failed.size).toBe(0);
  });

  it('reports a path that cannot be read as unreadable', async () => {
    // A directory where the journal file should be: it is there, and it is
    // not a journal.
    const journalPath = path.join(dir, 'sub', 'journal.jsonl');
    await fs.mkdir(journalPath, { recursive: true });
    const loaded = await new WorkflowJournal(journalPath).load();
    expect(loaded.kind).toBe('unreadable');
    expect(loaded).toHaveProperty('reason', expect.stringMatching(/\S/));
  });

  it('records a launch as a line no replay reads', async () => {
    const j = new WorkflowJournal(path.join(dir, 'sub', 'journal.jsonl'));
    await j.markLaunched();
    await j.append({ type: 'started', key: 'k1', agentId: '1' });

    const written = (
      await fs.readFile(path.join(dir, 'sub', 'journal.jsonl'), 'utf8')
    )
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(written[0]).toEqual({ type: 'launched', version: 1 });
    const replay = await loadedReplay(j);
    expect(replay.started.get('k1')).toHaveLength(1);
    expect(replay.results.size).toBe(0);
    expect(replay.failed.size).toBe(0);
  });

  it('does not fail a launch whose record cannot be written', async () => {
    // The parent of the run directory is a file, so the append cannot create
    // the directory it needs.
    const blocker = path.join(dir, 'blocker');
    await fs.writeFile(blocker, '');
    const j = new WorkflowJournal(path.join(blocker, 'run', 'journal.jsonl'));
    await expect(j.markLaunched()).resolves.toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')(
    'refuses symlinked roots and run directories',
    async () => {
      const outside = path.join(dir, 'outside');
      await fs.mkdir(outside);
      const rootLink = path.join(dir, 'root-link');
      await fs.symlink(outside, rootLink, 'dir');
      const rootJournal = new WorkflowJournal(
        path.join(rootLink, 'wf_1', 'journal.jsonl'),
        rootLink,
      );
      await expect(rootJournal.ensureExists()).resolves.toBe(false);

      const root = path.join(dir, 'runs');
      await fs.mkdir(root);
      await fs.symlink(outside, path.join(root, 'wf_2'), 'dir');
      const runJournal = new WorkflowJournal(
        path.join(root, 'wf_2', 'journal.jsonl'),
        root,
      );
      await expect(runJournal.ensureExists()).resolves.toBe(false);
      await expect(fs.readdir(outside)).resolves.toEqual([]);
    },
  );

  it('heals an existing journal mode to 0600', async () => {
    if (process.platform === 'win32') return;
    const journalPath = path.join(dir, 'wf_1', 'journal.jsonl');
    await fs.mkdir(path.dirname(journalPath));
    await fs.writeFile(journalPath, '{}\n', { mode: 0o644 });

    await expect(
      new WorkflowJournal(journalPath, dir).ensureExists(),
    ).resolves.toBe(true);

    expect((await fs.stat(journalPath)).mode & 0o777).toBe(0o600);
  });

  it('removes the empty run directory with a never-registered journal', async () => {
    const journalPath = path.join(dir, 'wf_1', 'journal.jsonl');
    const journal = new WorkflowJournal(journalPath, dir);
    await expect(journal.ensureExists()).resolves.toBe(true);

    await journal.remove();

    await expect(fs.access(path.dirname(journalPath))).rejects.toThrow();
  });

  it('refuses a journal FIFO carrying valid replay data', async () => {
    if (process.platform === 'win32') return;
    const journalPath = path.join(dir, 'wf_0123abcd', 'journal.jsonl');
    await fs.mkdir(path.dirname(journalPath));
    const payload = `${JSON.stringify({ type: 'result', key: 'k', agentId: '1', result: 'FIFO_WITH_WRITER' })}\n`;
    await fs.writeFile(journalPath, payload);
    expect(
      (await loadedReplay(new WorkflowJournal(journalPath, dir))).results.get(
        'k',
      )?.result,
    ).toBe('FIFO_WITH_WRITER');
    await fs.unlink(journalPath);
    execFileSync('mkfifo', [journalPath]);
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open');
    try {
      openSpy.mockImplementationOnce(async (...args) => {
        const reading = originalOpen(...args);
        const writer = await originalOpen(journalPath, fsConstants.O_WRONLY);
        await writer.writeFile(payload);
        await writer.close();
        // Keep the reader pending until the writer finishes. This supplies a
        // complete payload and EOF even without a regular-file check, while
        // allowing a missing O_NONBLOCK option to be asserted without a hang.
        return reading;
      });
      const loaded = await new WorkflowJournal(journalPath, dir).load();
      if (loaded.kind === 'loaded') {
        expect(loaded.replay.results.get('k')?.result).not.toBe(
          'FIFO_WITH_WRITER',
        );
      }
      expect(loaded.kind).toBe('unreadable');
      expect(openSpy).toHaveBeenCalledOnce();
      expect(openSpy.mock.calls[0][0]).toBe(journalPath);
      const flags = openSpy.mock.calls[0][1];
      expect(typeof flags).toBe('number');
      expect((flags as number) & fsConstants.O_NOFOLLOW).toBe(
        fsConstants.O_NOFOLLOW,
      );
      expect((flags as number) & fsConstants.O_NONBLOCK).toBe(
        fsConstants.O_NONBLOCK,
      );
    } finally {
      openSpy.mockRestore();
    }
  });

  it('refuses a foreign journal swapped in before the actual read', async () => {
    if (process.platform === 'win32') return;
    const journalPath = path.join(dir, 'wf_0123abcd', 'journal.jsonl');
    await fs.mkdir(path.dirname(journalPath));
    const localLine = `${JSON.stringify({ type: 'result', key: 'k', agentId: '1', result: 'LOCAL' })}\n`;
    await fs.writeFile(journalPath, localLine);
    expect(
      (await loadedReplay(new WorkflowJournal(journalPath, dir))).results.get(
        'k',
      )?.result,
    ).toBe('LOCAL');

    const foreignRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'wf-foreign-journal-'),
    );
    const foreign = path.join(foreignRoot, 'journal.jsonl');
    await fs.writeFile(
      foreign,
      `${JSON.stringify({ type: 'result', key: 'k', agentId: '1', result: 'FOREIGN' })}\n`,
    );
    const originalOpen = fs.open.bind(fs);
    const originalReadFile = fs.readFile.bind(fs);
    const openSpy = vi.spyOn(fs, 'open');
    const readFileSpy = vi.spyOn(fs, 'readFile');
    let refusal: string | undefined;
    let swapped = false;
    const swap = async () => {
      if (swapped) return;
      swapped = true;
      await fs.rename(journalPath, path.join(dir, 'original.jsonl'));
      await fs.symlink(foreign, journalPath);
    };
    try {
      // Plant the same swap on both the old path read and the new guarded open.
      readFileSpy.mockImplementationOnce(async (...args) => {
        expect((await fs.lstat(journalPath)).isSymbolicLink()).toBe(false);
        await swap();
        return originalReadFile(...args);
      });
      openSpy.mockImplementationOnce(async (...args) => {
        await swap();
        try {
          return await originalOpen(...args);
        } catch (error) {
          refusal = (error as NodeJS.ErrnoException).code;
          throw error;
        }
      });
      expect((await new WorkflowJournal(journalPath, dir).load()).kind).toBe(
        'unreadable',
      );
      expect(openSpy).toHaveBeenCalledOnce();
      expect(openSpy.mock.calls[0][0]).toBe(journalPath);
      const flags = openSpy.mock.calls[0][1];
      expect(typeof flags).toBe('number');
      expect((flags as number) & fsConstants.O_NOFOLLOW).toBe(
        fsConstants.O_NOFOLLOW,
      );
      expect(refusal).toBe('ELOOP');
      expect(await fs.readlink(journalPath)).toBe(foreign);
    } finally {
      readFileSpy.mockRestore();
      openSpy.mockRestore();
      await fs.rm(foreignRoot, { recursive: true, force: true });
    }
  });

  it('reads replay from the opened handle when the named journal is swapped', async () => {
    if (process.platform === 'win32') return;
    const journalPath = path.join(dir, 'wf_0123abcd', 'journal.jsonl');
    await fs.mkdir(path.dirname(journalPath));
    await fs.writeFile(
      journalPath,
      `${JSON.stringify({ type: 'result', key: 'k', agentId: '1', result: 'LOCAL' })}\n`,
    );
    const foreign = path.join(dir, 'foreign.jsonl');
    await fs.writeFile(
      foreign,
      `${JSON.stringify({ type: 'result', key: 'k', agentId: '1', result: 'FOREIGN' })}\n`,
    );
    const originalOpen = fs.open.bind(fs);
    let openedHandle: FileHandle | undefined;
    const openSpy = vi
      .spyOn(fs, 'open')
      .mockImplementationOnce(async (...args) => {
        const handle = await originalOpen(...args);
        vi.spyOn(handle, 'readFile');
        openedHandle = handle;
        await fs.rename(journalPath, path.join(dir, 'original.jsonl'));
        await fs.symlink(foreign, journalPath);
        return handle;
      });
    try {
      const loaded = await new WorkflowJournal(journalPath, dir).load();
      expect(loaded.kind).toBe('loaded');
      if (loaded.kind !== 'loaded') throw new Error('expected loaded replay');
      expect(loaded.replay.results.get('k')?.result).toBe('LOCAL');
      expect(openedHandle?.readFile).toHaveBeenCalledOnce();
      expect(await fs.readlink(journalPath)).toBe(foreign);
    } finally {
      openSpy.mockRestore();
    }
  });

  it('keeps a loaded replay when an actual handle close rejects', async () => {
    const journalPath = path.join(dir, 'journal.jsonl');
    await fs.writeFile(
      journalPath,
      `${JSON.stringify({ type: 'result', key: 'k', agentId: '1', result: 'LOCAL' })}\n`,
    );
    const originalOpen = fs.open.bind(fs);
    let closeCalls = 0;
    const openSpy = vi
      .spyOn(fs, 'open')
      .mockImplementationOnce(async (...args) => {
        const handle = await originalOpen(...args);
        const originalClose = handle.close.bind(handle);
        vi.spyOn(handle, 'close').mockImplementation(async () => {
          closeCalls += 1;
          await originalClose();
          throw Object.assign(new Error('simulated journal close rejection'), {
            code: 'EIO',
          });
        });
        return handle;
      });
    const previousRuntimeBaseDir = Storage.getRuntimeBaseDir();
    const previousDebugLogFile = process.env['QWEN_DEBUG_LOG_FILE'];
    Storage.setRuntimeBaseDir(dir);
    process.env['QWEN_DEBUG_LOG_FILE'] = '1';
    resetDebugLoggingState();
    const diagSessionId = '22222222-2222-4222-8222-222222222222';
    try {
      const replay = await runWithDebugLogSession(
        { getSessionId: () => diagSessionId },
        () => loadedReplay(new WorkflowJournal(journalPath, dir)),
      );
      expect(replay.results.get('k')?.result).toBe('LOCAL');
      expect(closeCalls).toBe(1);
      const logPath = Storage.getDebugLogPath(diagSessionId);
      await vi.waitFor(async () => {
        const logged = await fs.readFile(logPath, 'utf8');
        expect(logged).toContain('[WARN] [WORKFLOW_JOURNAL]');
        expect(logged).toContain(
          `closing workflow journal ${journalPath} failed: Error: simulated journal close rejection`,
        );
      });
    } finally {
      resetDebugLoggingState();
      Storage.setRuntimeBaseDir(previousRuntimeBaseDir);
      if (previousDebugLogFile === undefined) {
        delete process.env['QWEN_DEBUG_LOG_FILE'];
      } else {
        process.env['QWEN_DEBUG_LOG_FILE'] = previousDebugLogFile;
      }
      openSpy.mockRestore();
    }
  });
});

// #7: the resume prefix chain is seeded with the run's args, so a resume with
// different args yields a disjoint key space (cache misses → live re-run).
describe('deriveArgsSeed', () => {
  it('is deterministic for equal args and differs for different args', () => {
    expect(deriveArgsSeed({ a: 1 })).toBe(deriveArgsSeed({ a: 1 }));
    expect(deriveArgsSeed({ a: 1 })).not.toBe(deriveArgsSeed({ a: 2 }));
    expect(deriveArgsSeed(undefined)).toBe(deriveArgsSeed(null));
  });

  it('changes the first agent key when args change', () => {
    const k1 = deriveAgentKey(deriveArgsSeed({ topic: 'a' }), 'do x', {});
    const k2 = deriveAgentKey(deriveArgsSeed({ topic: 'b' }), 'do x', {});
    expect(k1).not.toBe(k2); // same prompt+opts, different args → different key
  });
});

// A resume that changed how hard an agent thinks, or what it may call, has to
// run that agent live. The sandbox normalizes spellings before the key is
// derived; that half is pinned end to end in workflow-orchestrator.test.ts.
describe('resume key for effort and disallowedTools', () => {
  it('projects both into the canonical opts', () => {
    expect(
      canonicalizeAgentOpts({
        label: 'ignored',
        effort: 'high',
        disallowedTools: ['run_shell_command', 'write_file'],
      }),
    ).toBe(
      JSON.stringify({
        disallowedTools: ['run_shell_command', 'write_file'],
        effort: 'high',
      }),
    );
  });

  it('gives a different effort a different key', () => {
    const low = deriveAgentKey('', 'review it', { effort: 'low' });
    expect(low).not.toBe(deriveAgentKey('', 'review it', { effort: 'high' }));
    expect(low).not.toBe(deriveAgentKey('', 'review it', {}));
    expect(low).toBe(deriveAgentKey('', 'review it', { effort: 'low' }));
  });

  it('gives a different deny set a different key', () => {
    expect(
      deriveAgentKey('', 'scan', { disallowedTools: ['write_file'] }),
    ).not.toBe(
      deriveAgentKey('', 'scan', { disallowedTools: ['edit', 'write_file'] }),
    );
  });
});

// An allowlist changes what the agent may call. The sandbox folds built-in
// spellings, order and duplicates before the key is derived (pinned in
// workflow-sandbox.test.ts); what it leaves alone reaches the key as written.
describe('resume key for tools', () => {
  it('projects the allowlist into the canonical opts', () => {
    expect(
      canonicalizeAgentOpts({
        label: 'ignored',
        tools: ['read_file', 'run_shell_command'],
      }),
    ).toBe(JSON.stringify({ tools: ['read_file', 'run_shell_command'] }));
  });

  it('gives a different allowlist a different key', () => {
    const narrow = deriveAgentKey('', 'scan', { tools: ['read_file'] });
    expect(narrow).not.toBe(
      deriveAgentKey('', 'scan', {
        tools: ['read_file', 'run_shell_command'],
      }),
    );
    expect(narrow).not.toBe(deriveAgentKey('', 'scan', {}));
    expect(narrow).toBe(deriveAgentKey('', 'scan', { tools: ['read_file'] }));
  });

  // Two names that reach one MCP tool are not folded, so they are two keys.
  // The skill says so; this keeps the sentence honest.
  it('keys two spellings of one MCP tool apart', () => {
    expect(
      deriveAgentKey('', 'scan', { tools: ['mcp__warehouse__query'] }),
    ).not.toBe(
      deriveAgentKey('', 'scan', { tools: ['query (warehouse MCP Server)'] }),
    );
  });
});
