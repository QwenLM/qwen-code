/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  type ManagedLocalStateHandle,
  openManagedLocalState,
  validateManagedLocalState,
} from './managed-local-state.js';
import { createTeamUsers, type TeamUsers } from './managed-team-users.js';

const options = {
  team: true,
  cliVersion: '1.0.0',
  runtimeFingerprint: 'sha256:test',
};
const first = '🦊'.repeat(12);
const second = '中'.repeat(128);
let handle: ManagedLocalStateHandle;
let users: TeamUsers;
let file: string;

beforeEach(async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'team-users-'));
  handle = await openManagedLocalState(directory, options);
  users = createTeamUsers(handle.directory, handle.state);
  file = path.join(handle.directory, 'state.json');
});

afterEach(async () => {
  await handle.release();
  await rm(handle.directory, { recursive: true, force: true });
});

it('persists only salted digests, preserving identity and returning detached public views', async () => {
  const { team, ...original } = handle.state;
  expect(users.needsSetup()).toBe(true);
  expect(await users.authenticate('admin', first)).toBeUndefined();
  const admin = await users.setup(first);
  const alice = await users.create('alice', first);
  expect(admin).toEqual({
    actorId: team!.adminActorId,
    username: 'admin',
    role: 'ADMIN',
    enabled: true,
  });
  expect(alice).toEqual({
    actorId: expect.any(String),
    username: 'alice',
    role: 'MEMBER',
    enabled: true,
  });
  const text = await readFile(file, 'utf8');
  expect(text).not.toContain(first);
  expect((await stat(file)).mode & 0o077).toBe(0);
  const saved = validateManagedLocalState(JSON.parse(text));
  expect(saved).toEqual({ ...original, team });
  const [a, b] = saved.team!.users.map((user) => user.passwordDigest!);
  expect(a!.salt).not.toEqual(b!.salt);
  expect(a!.hash).not.toEqual(b!.hash);
  a!.hash = 'bad';
  expect(() => validateManagedLocalState(saved)).toThrow('Invalid local state');
  await handle.release();
  handle = await openManagedLocalState(handle.directory, options);
  users = createTeamUsers(handle.directory, handle.state);
  expect(users.needsSetup()).toBe(false);
  await expect(users.setup(second)).rejects.toThrow('conflict');
  users.get(alice.actorId)!.enabled = false;
  expect(users.list()).toEqual([admin, alice]);
  expect(await users.authenticate('admin', first)).toEqual(admin);
  expect(await users.authenticate('alice', first)).toEqual(alice);
});

it('serializes across facades and drains pending updates before unlocking', async () => {
  const other = createTeamUsers(handle.directory, handle.state);
  const setup = users.setup(first);
  const duplicate = other.setup(second);
  await expect(duplicate).rejects.toThrow('conflict');
  await expect(setup).resolves.toMatchObject({ role: 'ADMIN' });
  const writes = Promise.all([
    users.create('alice', first),
    other.create('bob', second),
  ]);
  await Promise.all([handle.release(), handle.release()]);
  const members = await writes;
  handle = await openManagedLocalState(handle.directory, options);
  expect(
    createTeamUsers(handle.directory, handle.state).list().slice(1),
  ).toEqual(members);
  await expect(users.setEnabled(members[0].actorId, false)).rejects.toThrow(
    'forbidden',
  );
});

it('enforces identity, role and password boundaries without changing state on rejection', async () => {
  const admin = await users.setup(first);
  const original = await readFile(file, 'utf8');
  for (const password of [
    '🦊'.repeat(11),
    'a'.repeat(129),
    'a'.repeat(11) + '\ud800',
  ]) {
    await expect(users.create('alice', password)).rejects.toThrow(
      'invalid_input',
    );
  }
  await expect(users.create('Alice', first)).rejects.toThrow('invalid_input');
  await expect(users.create('admin', first)).rejects.toThrow('conflict');
  await expect(users.resetPassword(admin.actorId, first)).rejects.toThrow(
    'forbidden',
  );
  await expect(users.setEnabled(admin.actorId, false)).rejects.toThrow(
    'forbidden',
  );
  await expect(users.setEnabled('missing', true)).rejects.toThrow('not_found');
  expect(users.get('missing')).toBeUndefined();
  expect(await users.authenticate('missing', first)).toBeUndefined();
  await expect(
    users.changePassword(admin.actorId, second, first),
  ).rejects.toThrow('invalid_password');
  expect(await readFile(file, 'utf8')).toBe(original);
  await users.changePassword(admin.actorId, first, second);
  expect(await users.authenticate('admin', first)).toBeUndefined();
  expect(await users.authenticate('admin', second)).toEqual(admin);
});

it('keeps a reset member disabled until explicitly re-enabled', async () => {
  await users.setup(first);
  const alice = await users.create('alice', first);
  await users.setEnabled(alice.actorId, false);
  await users.resetPassword(alice.actorId, second);
  expect(await users.authenticate('alice', second)).toBeUndefined();
  await expect(
    users.changePassword(alice.actorId, second, first),
  ).rejects.toThrow('invalid_password');
  await users.setEnabled(alice.actorId, true);
  expect(await users.authenticate('alice', first)).toBeUndefined();
  expect(await users.authenticate('alice', second)).toEqual(alice);
});

it('refuses a write that would exceed the restart read limit', async () => {
  await handle.release();
  const state = { ...handle.state, padding: '' };
  state.padding = 'x'.repeat(16 * 1024 - JSON.stringify(state).length);
  const original = JSON.stringify(state);
  await writeFile(file, original);
  handle = await openManagedLocalState(handle.directory, options);
  users = createTeamUsers(handle.directory, handle.state);
  await expect(users.setup(first)).rejects.toThrow('state_full');
  expect(users.needsSetup()).toBe(true);
  expect(await readFile(file, 'utf8')).toBe(original);
});

it('keeps state permission errors distinct from a username conflict', async () => {
  await chmod(file, 0o644);
  await expect(users.setup(first)).rejects.toThrow(
    /private regular file \(mode 0600\)/,
  );
  expect(users.needsSetup()).toBe(true);
  await chmod(file, 0o600);
});

it('does not overwrite corrupted state or publish a failed write', async () => {
  await writeFile(file, '{');
  await expect(users.setup(first)).rejects.toThrow(/JSON/u);
  expect(await readFile(file, 'utf8')).toBe('{');
  expect(users.needsSetup()).toBe(true);
});

it('reports a read-back mismatch as a conflict without changing memory state', async () => {
  const original = await readFile(file, 'utf8');
  await writeFile(file, JSON.stringify({ ...handle.state, padding: 'other' }));
  await expect(users.setup(first)).rejects.toThrow('conflict');
  expect(users.needsSetup()).toBe(true);
  await writeFile(file, original);
  await users.setup(second);
  expect(users.needsSetup()).toBe(false);
});
