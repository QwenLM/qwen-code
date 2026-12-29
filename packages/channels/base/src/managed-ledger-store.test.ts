/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ManagedLedgerStore,
  acquireManagedChannelLock,
  managedChannelEntryDir,
  managedChannelLedgerFile,
} from './managed-ledger-store.js';

interface TestState {
  version: 1;
  count: number;
}

function isTestState(value: unknown): value is TestState {
  return (
    !!value &&
    typeof value === 'object' &&
    (value as TestState).version === 1 &&
    typeof (value as TestState).count === 'number'
  );
}

describe('ManagedLedgerStore', () => {
  const dirs: string[] = [];
  const makeDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'managed-ledger-store-'));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('derives distinct ledger files for distinct destination identities in the same entry dir', () => {
    const dir = makeDir();
    const a = managedChannelLedgerFile(dir, 'dest-a');
    const b = managedChannelLedgerFile(dir, 'dest-b');
    expect(a).not.toBe(b);
    expect(a.startsWith(dir)).toBe(true);
    expect(managedChannelEntryDir(dir, 'wecom', ['bot', 'id-1'])).not.toBe(
      managedChannelEntryDir(dir, 'wecom', ['bot', 'id-2']),
    );
  });

  it('round-trips valid state atomically and returns undefined on ENOENT', () => {
    const dir = makeDir();
    const store = new ManagedLedgerStore<TestState>({
      directory: dir,
      identityKey: 'id-1',
      label: 'Demo',
      validate: isTestState,
    });
    expect(store.load()).toBeUndefined();
    store.save({ version: 1, count: 42 });
    expect(store.load()).toEqual({ version: 1, count: 42 });
  });

  it('distinguishes unreadable I/O, invalid JSON, and schema-invalid state', () => {
    const dir = makeDir();
    const store = new ManagedLedgerStore<TestState>({
      directory: dir,
      identityKey: 'id-1',
      label: 'Demo',
      validate: isTestState,
    });

    writeFileSync(store.file, '{not-json');
    expect(() => store.load()).toThrow(
      `Managed Demo state at ${store.file} is not valid JSON; restore it before restarting.`,
    );

    writeFileSync(store.file, JSON.stringify({ version: 2 }));
    expect(() => store.load()).toThrow(
      `Managed Demo state at ${store.file} is invalid; restore it before restarting.`,
    );

    rmSync(store.file);
    mkdirSync(store.file);
    expect(() => store.load()).toThrow(
      `Managed Demo state at ${store.file} could not be read; restore it before restarting.`,
    );
  });

  it('reads and archives stranded legacy managed-state.json', () => {
    const dir = makeDir();
    const store = new ManagedLedgerStore<TestState>({
      directory: dir,
      identityKey: 'id-1',
      label: 'Demo',
      validate: isTestState,
    });
    expect(store.readStrandedLegacy()).toBeUndefined();
    expect(store.archiveStrandedLegacy()).toBeUndefined();

    const legacy = join(dir, 'managed-state.json');
    writeFileSync(legacy, JSON.stringify({ pending: [1], outbound: [] }));
    const raw = store.readStrandedLegacy();
    expect(raw?.readable).toBe(true);
    expect(raw?.path).toBe(legacy);
    expect(raw?.parsed).toEqual({ pending: [1], outbound: [] });

    const archived = store.archiveStrandedLegacy();
    expect(archived).toBeDefined();
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(archived!)).toBe(true);
    expect(JSON.parse(readFileSync(archived!, 'utf8'))).toEqual({
      pending: [1],
      outbound: [],
    });
  });

  it('flags unreadable legacy managed-state.json without throwing', () => {
    const dir = makeDir();
    const store = new ManagedLedgerStore<TestState>({
      directory: dir,
      identityKey: 'id-1',
      label: 'Demo',
      validate: isTestState,
    });
    writeFileSync(join(dir, 'managed-state.json'), '{broken');
    expect(store.readStrandedLegacy()).toEqual({
      path: join(dir, 'managed-state.json'),
      readable: false,
    });
  });

  it('acquires an exclusive directory lock and rejects a concurrent owner', async () => {
    const dir = join(makeDir(), 'entry-lock');
    const release = await acquireManagedChannelLock(dir, () => {});
    try {
      await expect(acquireManagedChannelLock(dir, () => {})).rejects.toThrow();
    } finally {
      await release();
    }
    const releaseAgain = await acquireManagedChannelLock(dir, () => {});
    await releaseAgain();
  });
});
