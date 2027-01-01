/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import {
  localUsername,
  type ManagedLocalState,
  updateTeamUsers,
} from './managed-local-state.js';

type StoredUser = NonNullable<ManagedLocalState['team']>['users'][number];
export type TeamUser = Pick<
  StoredUser,
  'actorId' | 'username' | 'role' | 'enabled'
>;
export type TeamUsers = ReturnType<typeof createTeamUsers>;

function publicUser({
  actorId,
  username,
  role,
  enabled,
}: StoredUser): TeamUser {
  return { actorId, username, role, enabled };
}

function validPassword(password: string) {
  if (
    typeof password !== 'string' ||
    password.length > 256 ||
    /[\uD800-\uDFFF]/u.test(password)
  )
    return false;
  const length = Array.from(password).length;
  return length >= 12 && length <= 128;
}

export function reachesPasswordComparison(
  username: string,
  password: string,
): boolean {
  return localUsername.safeParse(username).success && validPassword(password);
}

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password,
      salt,
      32,
      { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
      (error, key) => {
        if (error) reject(new Error('conflict'));
        else resolve(key);
      },
    );
  });
}

async function digest(password: string) {
  if (!validPassword(password)) throw new Error('invalid_input');
  const salt = randomBytes(16);
  const hash = await derive(password, salt);
  return {
    algorithm: 'scrypt-v1' as const,
    salt: salt.toString('hex'),
    hash: hash.toString('hex'),
  };
}

async function matches(user: StoredUser | undefined, password: string) {
  if (!validPassword(password)) return false;
  const stored = user?.passwordDigest;
  const salt = stored ? Buffer.from(stored.salt, 'hex') : Buffer.alloc(16);
  const expected = stored ? Buffer.from(stored.hash, 'hex') : Buffer.alloc(32);
  return (
    timingSafeEqual(await derive(password, salt), expected) &&
    !!stored &&
    !!user?.enabled
  );
}

function findUser(users: StoredUser[], actorId: string, memberOnly = false) {
  const user = users.find((candidate) => candidate.actorId === actorId);
  if (!user) throw new Error('not_found');
  if (memberOnly && user.role !== 'MEMBER') throw new Error('forbidden');
  return user;
}

export function createTeamUsers(directory: string, state: ManagedLocalState) {
  const team = state.team;
  if (!team) throw new Error('forbidden');
  const update = <T>(mutate: (users: StoredUser[]) => Promise<T>) =>
    updateTeamUsers(directory, state, mutate);
  return {
    needsSetup: () => !findUser(team.users, team.adminActorId).passwordDigest,
    list: () => team.users.map(publicUser),
    get(actorId: string) {
      const user = team.users.find(
        (candidate) => candidate.actorId === actorId,
      );
      return user && publicUser(user);
    },
    setup(password: string) {
      return update(async (users) => {
        const admin = findUser(users, team.adminActorId);
        if (admin.passwordDigest) throw new Error('conflict');
        admin.passwordDigest = await digest(password);
        return publicUser(admin);
      });
    },
    async authenticate(username: string, password: string) {
      if (!localUsername.safeParse(username).success) return undefined;
      const user = team.users.find(
        (candidate) => candidate.username === username,
      );
      if (!(await matches(user, password)) || !user) return undefined;
      const current = findUser(team.users, user.actorId);
      return current.enabled && current.passwordDigest === user.passwordDigest
        ? publicUser(current)
        : undefined;
    },
    create(username: string, password: string) {
      return update(async (users) => {
        if (!localUsername.safeParse(username).success)
          throw new Error('invalid_input');
        if (users.some((user) => user.username === username))
          throw new Error('conflict');
        const member: StoredUser = {
          actorId: randomUUID(),
          username,
          role: 'MEMBER',
          enabled: true,
          passwordDigest: await digest(password),
        };
        users.push(member);
        return publicUser(member);
      });
    },
    setEnabled(actorId: string, enabled: boolean) {
      return update(async (users) => {
        if (typeof enabled !== 'boolean') throw new Error('invalid_input');
        findUser(users, actorId, true).enabled = enabled;
      });
    },
    resetPassword(actorId: string, password: string) {
      return update(async (users) => {
        const member = findUser(users, actorId, true);
        member.passwordDigest = await digest(password);
      });
    },
    changePassword(actorId: string, currentPassword: string, password: string) {
      return update(async (users) => {
        const user = findUser(users, actorId);
        if (!(await matches(user, currentPassword)))
          throw new Error('invalid_password');
        user.passwordDigest = await digest(password);
      });
    },
  };
}
