/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  createInboxKnowledgePreferenceStore,
  type InboxKnowledgePreference,
} from './knowledge-preference-store.js';

const item: InboxKnowledgePreference = {
  workspaceId: 'a',
  eventKind: 'pr_attention',
  routine: 'maintenance',
  preference: 'flash',
};

it('persists only scoped choices, checks access before IO and survives revoke and restart', ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-knowledge-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'prefs.json');
  let allowed = true;
  const open = () =>
    createInboxKnowledgePreferenceStore({ file, canAccess: () => allowed });
  const store = open();
  const specific: InboxKnowledgePreference = {
    ...item,
    prSignal: 'failingCi',
    preference: 'low_cost',
  };
  const other = { ...item, workspaceId: 'b' };
  store.save('a', [item, specific], store.list('a').revision);
  store.save('b', [other], store.list('b').revision);
  if (process.platform !== 'win32')
    expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(open().listForWorkspace('a')).toEqual([item, specific]);
  const { revision } = open().list('a');
  open().revoke(item, revision);
  expect(open().listForWorkspace('a')).toEqual([specific]);
  expect(open().listForWorkspace('b')).toEqual([other]);
  const persisted = readFileSync(file, 'utf8');
  allowed = false;
  expect(store.listForWorkspace('a')).toEqual([]);
  expect(() => store.save('a', [item], revision)).toThrow();
  expect(() => store.revoke(other, revision)).toThrow();
  expect(readFileSync(file, 'utf8')).toBe(persisted);
  for (const broken of [
    '{',
    ' '.repeat(512 * 1024 + 1),
    JSON.stringify({ version: 1, revision, items: [item, item] }),
    JSON.stringify({ version: 1, revision, items: [{ ...item, text: 'raw' }] }),
  ]) {
    writeFileSync(file, broken);
    expect(store.listForWorkspace('a')).toEqual([]);
    allowed = true;
    expect(() => open().list('a')).toThrow();
    expect(() => store.listForWorkspace('a')).toThrow();
    expect(() => open().save('a', [item], revision)).toThrow();
    expect(readFileSync(file, 'utf8')).toBe(broken);
    allowed = false;
  }
});
