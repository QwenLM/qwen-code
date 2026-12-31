/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  lockDraft,
  lockDraftForCleanup,
  removeReportDraftTemps,
  reportDraftPath,
  reportDraftPathIfAddressable,
} from './session-report-storage.js';

const uuid = '550e8400-e29b-41d4-a716-446655440206';
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'report-draft-storage-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

it('normalizes plain UUID ids without changing agent ids', () => {
  expect(reportDraftPath(root, uuid)).toBe(
    path.join(root, 'report-drafts', `${uuid}.json`),
  );
  expect(reportDraftPath(root, uuid.toUpperCase())).toBe(
    path.join(root, 'report-drafts', `${uuid}.json`),
  );
  const agent = `${uuid}-agent-Worker.1`;
  expect(reportDraftPath(root, agent)).toBe(
    path.join(root, 'report-drafts', `${agent}.json`),
  );
  expect(() => reportDraftPath(root, 'too-short')).toThrow(
    'Invalid report session',
  );
  expect(() => reportDraftPath(root, 'z'.repeat(36))).toThrow(
    'Invalid report session',
  );
  expect(reportDraftPathIfAddressable(root, 'deferred')).toBeUndefined();
});

it('holds the directory identity until release and removes its lock', async () => {
  const file = reportDraftPath(root, uuid);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = await lockDraft(file);
  expect(fs.existsSync(`${file}.lock`)).toBe(true);
  expect(() => lock.assertHeld()).not.toThrow();
  await lock.release();
  expect(fs.existsSync(`${file}.lock`)).toBe(false);
});

it('does not release a lock acquired in a replacement directory', async () => {
  const file = reportDraftPath(root, uuid);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const first = await lockDraft(file);
  fs.renameSync(dir, path.join(root, 'report-drafts-old'));
  fs.mkdirSync(dir);
  const second = await lockDraft(file);
  try {
    expect(() => first.assertHeld()).toThrow('Report lock lost');
    await first.release();
    expect(fs.existsSync(`${file}.lock`)).toBe(true);
    expect(() => second.assertHeld()).not.toThrow();
  } finally {
    await second.release().catch(() => {});
  }
  expect(fs.existsSync(`${file}.lock`)).toBe(false);
});

it('removes the draft directory it created when a cleanup lock is released', async () => {
  const file = reportDraftPath(root, uuid);
  const dir = path.dirname(file);
  const lock = await lockDraftForCleanup(file);
  expect(fs.existsSync(dir)).toBe(true);
  await lock.release();
  expect(fs.existsSync(dir)).toBe(false);
});

it('keeps a preexisting draft directory when a cleanup lock is released', async () => {
  const file = reportDraftPath(root, uuid);
  const dir = path.dirname(file);
  fs.mkdirSync(dir);
  const lock = await lockDraftForCleanup(file);
  await lock.release();
  expect(fs.existsSync(dir)).toBe(true);
});

it.each([lockDraft, lockDraftForCleanup])(
  'retries %p when the report directory disappears during acquisition',
  async (lock) => {
    const file = reportDraftPath(root, uuid);
    const dir = path.dirname(file);
    fs.mkdirSync(dir);
    const lstat = fs.lstatSync;
    let checks = 0;
    const spy = vi
      .spyOn(fs, 'lstatSync')
      .mockImplementation((target, options) => {
        if (target === dir && ++checks === 2) fs.rmdirSync(dir);
        return lstat(target, options);
      });
    try {
      const acquired = await lock(file);
      expect(() => acquired.assertHeld()).not.toThrow();
      await acquired.release();
      expect(checks).toBeGreaterThan(2);
    } finally {
      spy.mockRestore();
    }
  },
);

it('cleans only atomic temp files belonging to the draft', async () => {
  const file = reportDraftPath(root, uuid);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const names = [
    `${path.basename(file)}.0123456789ab.tmp`,
    `${path.basename(file)}.not-a-hash.tmp`,
    `${path.basename(file)}.abcd.tmp`,
    'other.json.0123456789ab.tmp',
  ];
  for (const name of names) fs.writeFileSync(path.join(dir, name), '{}');
  await removeReportDraftTemps(file);
  expect(fs.readdirSync(dir).sort()).toEqual(
    [
      `${path.basename(file)}.not-a-hash.tmp`,
      `${path.basename(file)}.abcd.tmp`,
      'other.json.0123456789ab.tmp',
    ].sort(),
  );
});
