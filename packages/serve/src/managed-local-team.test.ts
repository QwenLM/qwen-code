/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  openManagedLocalState,
  resetManagedLocalStorageBeforeStartup,
  resolveManagedLocalStateDirectory,
  validateManagedLocalState,
} from './managed-local-state.js';

it('keeps recovery advice scoped to the installation that failed', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'qwen-team-recovery-'));
  vi.stubEnv('QWEN_HOME', home);
  try {
    for (const team of [false, true]) {
      const local = await openManagedLocalState(undefined, {
        team,
        cliVersion: '1.0.0',
        runtimeFingerprint: `sha256:${'a'.repeat(64)}`,
      });
      try {
        const log = path.join(local.directory, 'logs', 'server.log');
        await writeFile(log, 'Unsupported database file version');
        const message = (await local.diagnoseJavaFailure(log))
          ?.formattedMessage;
        if (team) {
          expect(message).toContain('qwen serve --managed --team');
          expect(message).toContain(local.directory);
          expect(message).not.toContain('--reset-local-storage');
          await writeFile(log, 'Database may be already in use');
          const locked = await local.diagnoseJavaFailure(log);
          expect(locked?.formattedMessage).toContain(
            'qwen serve --managed --team',
          );
        } else {
          expect(message).toContain(
            'qwen serve --managed --reset-local-storage',
          );
        }
      } finally {
        await local.release();
      }
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it('keeps the team administrator stable and rejects ambiguous or inactive identities', async () => {
  expect(resolveManagedLocalStateDirectory(undefined, true)).not.toEqual(
    resolveManagedLocalStateDirectory(),
  );
  const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-team-'));
  const options = {
    team: true,
    cliVersion: '1.0.0',
    runtimeFingerprint: `sha256:${'a'.repeat(64)}`,
  };
  try {
    const first = await openManagedLocalState(dir, options);
    await first.release();
    const { team } = first.state;
    if (!team) throw new Error('missing team');
    const admin = team.users[0]!;
    expect(admin).toEqual({
      actorId: team.adminActorId,
      username: 'admin',
      role: 'ADMIN',
      enabled: true,
    });
    const member = {
      ...admin,
      actorId: randomUUID(),
      username: 'alice',
      role: 'MEMBER',
    };
    const validate = (users: unknown[]) =>
      validateManagedLocalState({ ...first.state, team: { ...team, users } });
    expect(() => validate([member, admin])).not.toThrow();
    for (const users of [
      [],
      [member],
      [{ ...admin, enabled: false }],
      [{ ...admin, role: 'MEMBER' }],
      [admin, { ...member, username: 'admin' }],
      [admin, { ...member, actorId: admin.actorId }],
      [admin, { ...member, role: 'ROOT' }],
    ]) {
      expect(() => validate(users)).toThrow(/Invalid local state/u);
    }
    await expect(openManagedLocalState(dir)).rejects.toThrow(/mode mismatch/u);
    await expect(resetManagedLocalStorageBeforeStartup(dir)).rejects.toThrow(
      /mode mismatch/u,
    );
    const next = await openManagedLocalState(dir, options);
    await next.release();
    expect(next.state.team).toEqual(team);
    const personal = path.join(dir, 'personal');
    const single = await openManagedLocalState(personal, {
      ...options,
      team: false,
    });
    await single.release();
    expect(single.state.schemaVersion).toBe(1);
    await expect(openManagedLocalState(personal, options)).rejects.toThrow(
      /mode mismatch/u,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
