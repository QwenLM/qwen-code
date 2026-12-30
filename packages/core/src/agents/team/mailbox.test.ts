/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { MailboxMessage } from './mailbox.js';
import {
  getInboxPath,
  readInbox,
  writeMessage,
  consumeUnread,
  clearInbox,
  clearAllInboxes,
  sendStructuredMessage,
  disposeInboxLocks,
} from './mailbox.js';
import { mockCompromisedLock } from '../../test-utils/mock-compromised-lock.js';

vi.mock('node:fs/promises', { spy: true });

vi.mock('../../config/storage.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../../config/storage.js')>();
  let mockGlobalDir = '';
  return {
    ...original,
    Storage: {
      ...original.Storage,
      getGlobalQwenDir: () => mockGlobalDir,
      __setMockGlobalDir: (dir: string) => {
        mockGlobalDir = dir;
      },
    },
  };
});

import { Storage } from '../../config/storage.js';

function setMockDir(dir: string): void {
  (
    Storage as unknown as {
      __setMockGlobalDir: (d: string) => void;
    }
  ).__setMockGlobalDir(dir);
}

function makeMessage(overrides?: Partial<MailboxMessage>): MailboxMessage {
  return {
    from: 'leader',
    text: 'hello',
    timestamp: new Date().toISOString(),
    read: false,
    ...overrides,
  };
}

/** Write makeMessage(overrides) to `to` (the worker by default) in 'team'. */
const post = (overrides?: Partial<MailboxMessage>, to = 'worker') =>
  writeMessage('team', to, makeMessage(overrides));

describe('mailbox', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mailbox-test-'));
    setMockDir(tmpDir);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('returns correct inbox path', () => {
    const p = getInboxPath('my-team', 'worker');
    expect(p).toBe(
      path.join(tmpDir, 'teams', 'my-team', 'inboxes', 'worker.json'),
    );
  });

  it('returns empty array for nonexistent inbox', async () => {
    const messages = await readInbox('team', 'nobody');
    expect(messages).toEqual([]);
  });

  it('writes and reads a message', async () => {
    const msg = makeMessage({ text: 'task assigned' });
    await writeMessage('team', 'worker', msg);

    const messages = await readInbox('team', 'worker');
    expect(messages).toHaveLength(1);
    expect(messages[0]!.text).toBe('task assigned');
    expect(messages[0]!.read).toBe(false);
  });

  it('appends multiple messages', async () => {
    await post({ text: 'first' });
    await post({ text: 'second' });

    const messages = await readInbox('team', 'worker');
    expect(messages).toHaveLength(2);
    expect(messages[0]!.text).toBe('first');
    expect(messages[1]!.text).toBe('second');
  });

  it('compacts aged read messages but keeps recent and unread ones', async () => {
    // Bounds the leader inbox once consumption marks messages read:
    // read entries past the retention window are dropped on the next
    // write, while recent read entries and all unread entries survive.
    const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const recent = new Date(Date.now() - 60 * 1000).toISOString();

    await post({ text: 'aged-read', read: true, timestamp: old }, 'leader');
    await post(
      { text: 'recent-read', read: true, timestamp: recent },
      'leader',
    );
    await post({ text: 'aged-unread', read: false, timestamp: old }, 'leader');

    // A subsequent write runs the retention compaction.
    await post({ text: 'fresh' }, 'leader');

    const texts = (await readInbox('team', 'leader')).map((m) => m.text);
    expect(texts).not.toContain('aged-read'); // read + aged → dropped
    expect(texts).toContain('recent-read'); // read but within window → kept
    expect(texts).toContain('aged-unread'); // unread → never dropped
    expect(texts).toContain('fresh');
  });

  it('still writes the message when the lock is compromised', async () => {
    const { lockSpy, getOnCompromised } = mockCompromisedLock();

    try {
      await expect(post({ text: 'compromised' })).resolves.toBeUndefined();
      expect(getOnCompromised()).toBeTypeOf('function');
    } finally {
      lockSpy.mockRestore();
    }

    const messages = await readInbox('team', 'worker');
    expect(messages.map((m) => m.text)).toEqual(['compromised']);
  });

  it('returns unread messages and marks them read', async () => {
    await post({ text: 'a' });
    await post({ text: 'b' });

    const unread = await consumeUnread('team', 'worker');
    expect(unread).toHaveLength(2);
    expect(unread[0]!.text).toBe('a');

    // All should now be read
    const remaining = await readInbox('team', 'worker');
    expect(remaining.every((m) => m.read)).toBe(true);
  });

  it('returns empty when all messages already read', async () => {
    await post({ read: true });
    const unread = await consumeUnread('team', 'worker');
    expect(unread).toEqual([]);
  });

  it('returns empty for nonexistent inbox', async () => {
    // Ensure the inbox directory exists so ensureInboxFile
    // can create the file.
    const unread = await consumeUnread('team', 'nobody');
    expect(unread).toEqual([]);
  });

  it('only consumes messages of matching type', async () => {
    await post({ text: 'shutdown', type: 'shutdown_request' });
    await post({ text: 'task', type: 'task_assignment' });

    const shutdowns = await consumeUnread('team', 'worker', 'shutdown_request');
    expect(shutdowns).toHaveLength(1);
    expect(shutdowns[0]!.text).toBe('shutdown');

    // The task_assignment should still be unread
    const remaining = await readInbox('team', 'worker');
    const unreadRemaining = remaining.filter((m) => !m.read);
    expect(unreadRemaining).toHaveLength(1);
    expect(unreadRemaining[0]!.type).toBe('task_assignment');
  });

  it('clears an inbox', async () => {
    await post();
    await clearInbox('team', 'worker');

    const messages = await readInbox('team', 'worker');
    expect(messages).toEqual([]);
  });

  it('does not throw when clearing nonexistent inbox', async () => {
    await expect(clearInbox('team', 'nobody')).resolves.not.toThrow();
  });

  it('clears all inboxes for a team', async () => {
    await writeMessage('team', 'w1', makeMessage());
    await writeMessage('team', 'w2', makeMessage());

    await clearAllInboxes('team');

    expect(await readInbox('team', 'w1')).toEqual([]);
    expect(await readInbox('team', 'w2')).toEqual([]);
  });

  it('evicts inbox locks for one team and reports the count', async () => {
    // writeMessage creates a per-inbox lock under the team's inboxes dir.
    await writeMessage('alpha', 'w1', makeMessage());
    await writeMessage('alpha', 'w2', makeMessage());
    await writeMessage('beta', 'w1', makeMessage());

    // Evicts only alpha's two locks.
    expect(disposeInboxLocks('alpha')).toBe(2);
    // Idempotent: nothing left for alpha.
    expect(disposeInboxLocks('alpha')).toBe(0);
    // Team isolation: beta's lock survived alpha's eviction.
    expect(disposeInboxLocks('beta')).toBe(1);
  });

  it('clearAllInboxes evicts the team inbox locks too', async () => {
    await writeMessage('gamma', 'w1', makeMessage());
    await writeMessage('gamma', 'w2', makeMessage());

    await clearAllInboxes('gamma');

    // Already evicted by clearAllInboxes.
    expect(disposeInboxLocks('gamma')).toBe(0);
  });

  it('sends a structured message with type', async () => {
    await sendStructuredMessage('team', 'worker', {
      from: 'leader',
      type: 'shutdown_request',
      text: 'please shut down',
      color: '#FF0000',
      summary: 'shutdown requested',
    });

    const messages = await readInbox('team', 'worker');
    expect(messages).toHaveLength(1);
    expect(messages[0]!.type).toBe('shutdown_request');
    expect(messages[0]!.color).toBe('#FF0000');
    expect(messages[0]!.summary).toBe('shutdown requested');
    expect(messages[0]!.read).toBe(false);
    expect(messages[0]!.timestamp).toBeDefined();
  });

  it('keeps a healthy teammate inbox intact after a transient read failure', async () => {
    await post({ text: 'pending' });
    const failure = Object.assign(new Error('temporary I/O failure'), {
      code: 'EIO',
    });
    vi.mocked(fs.readFile).mockRejectedValueOnce(failure);
    await expect(consumeUnread('team', 'worker')).rejects.toBe(failure);
    const retried = await consumeUnread('team', 'worker');
    expect(retried.map((message) => message.text)).toEqual(['pending']);
  });

  it('writeMessage quarantines a corrupt inbox and keeps delivering', async () => {
    // A corrupt inbox used to fail every later writeMessage / consumeUnread on
    // the file, so the teammate never received another message, shutdown
    // requests included. Like the leader path, the corrupt file is renamed to
    // `.corrupt-{ts}` (kept for forensics, never clobbered) and delivery
    // continues on a fresh inbox.
    await post({ text: 'preserved-1' });

    // Truncate the file mid-array to simulate a kill during write.
    const inboxPath = getInboxPath('team', 'worker');
    await fs.writeFile(inboxPath, '[ {"from":"leader","te', 'utf-8');

    await post({ text: 'new' });

    // The corrupt content survives in the quarantine file.
    const dir = path.dirname(inboxPath);
    const entries = await fs.readdir(dir);
    const quarantined = entries.find((e) =>
      e.startsWith('worker.json.corrupt-'),
    );
    expect(quarantined).toBeDefined();
    const raw = await fs.readFile(path.join(dir, quarantined!), 'utf-8');
    expect(raw).toBe('[ {"from":"leader","te');

    // The fresh inbox carries the new message and stays usable.
    const messages = await readInbox('team', 'worker');
    expect(messages.map((m) => m.text)).toEqual(['new']);
    const consumed = await consumeUnread('team', 'worker');
    expect(consumed.map((m) => m.text)).toEqual(['new']);
  });

  it('handles concurrent writes without corruption', async () => {
    const count = 10;
    const promises = Array.from({ length: count }, (_, i) =>
      post({ text: `msg-${i}` }),
    );
    await Promise.all(promises);

    const messages = await readInbox('team', 'worker');
    expect(messages).toHaveLength(count);
    // All messages should be present (order may vary).
    const texts = messages.map((m) => m.text).sort();
    const expected = Array.from({ length: count }, (_, i) => `msg-${i}`).sort();
    expect(texts).toEqual(expected);
  });

  // Regression (lockless reads during concurrent writes): `writeMessage` did
  // `fs.writeFile` (O_TRUNC) under a `proper-lockfile` write lock, but
  // `readInbox` takes no lock, so the leader's 500ms poll could see a 0-byte or
  // partial file in the truncate→write window; `JSON.parse` threw and
  // `readLeaderInboxOrQuarantine` renamed the inbox to `.corrupt-{ts}`,
  // dropping unread teammate messages. Writes now go tmp-file + rename (atomic
  // on POSIX), so a lockless reader sees the old or new file, never a partial
  // one. This stresses the race: many concurrent writers and readers, and no
  // read may throw.
  it('lockless readInbox never sees a partial file mid-write', async () => {
    const writeCount = 10;
    const readCount = 200;

    // Seed the inbox so the first reads have something to parse.
    await post({ text: 'seed' });

    const writes = Array.from({ length: writeCount }, (_, i) =>
      post({ text: `w-${i}` }),
    );
    const reads = Array.from({ length: readCount }, () =>
      readInbox('team', 'worker'),
    );

    // Promise.all rejects on the first failure, which is exactly
    // what we want: any parse or I/O error should fail this test.
    const [, readResults] = await Promise.all([
      Promise.all(writes),
      Promise.all(reads),
    ]);

    // Every read returned a parseable array — no quarantine, no
    // dropped messages.
    for (const result of readResults) {
      expect(Array.isArray(result)).toBe(true);
    }

    const finalMessages = await readInbox('team', 'worker');
    expect(finalMessages).toHaveLength(writeCount + 1);
  });
});
