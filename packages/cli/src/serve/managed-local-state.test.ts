/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
  chmod,
  symlink,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openManagedLocalState } from './managed-local-state.js';

describe.skipIf(process.platform === 'win32')(
  'Managed local persistent state',
  () => {
    let temporary: string;
    beforeEach(async () => {
      temporary = await mkdtemp(path.join(os.tmpdir(), 'managed-local-state-'));
    });
    afterEach(async () => {
      await rm(temporary, { recursive: true, force: true });
    });

    it('retains credentials, identity and ports on restart and excludes concurrent launchers', async () => {
      const directory = path.join(temporary, 'data');
      const first = await openManagedLocalState(directory);
      try {
        expect((await stat(directory)).mode & 0o777).toBe(0o700);
        expect(
          (await stat(path.join(directory, 'state.json'))).mode & 0o777,
        ).toBe(0o600);
        expect(first.state).not.toHaveProperty('brokerPort');
        expect(
          new Set([first.state.javaPort, first.state.harnessPort]).size,
        ).toBe(2);
        expect(
          JSON.parse(
            await readFile(path.join(directory, 'state.json'), 'utf8'),
          ),
        ).toEqual(first.state);
        expect(
          new Set([
            first.state.publicToken,
            first.state.harnessToken,
            first.state.brokerToken,
            first.state.signingKey,
            first.state.writerBindingKey,
            first.state.runtimeCredentialKey,
          ]).size,
        ).toBe(6);
        await expect(openManagedLocalState(directory)).rejects.toThrow(
          'already in use',
        );
      } finally {
        await first.release();
      }
      const second = await openManagedLocalState(directory);
      try {
        expect(second.state).toEqual(first.state);
      } finally {
        await second.release();
      }
    });

    it('accepts schema 1 state with a legacy broker port without using or rewriting it', async () => {
      const directory = path.join(temporary, 'data');
      const first = await openManagedLocalState(directory);
      await first.release();
      const statePath = path.join(directory, 'state.json');
      const current = JSON.parse(await readFile(statePath, 'utf8')) as Record<
        string,
        unknown
      >;
      const legacy = { ...current, brokerPort: current['javaPort'] };
      await writeFile(statePath, `${JSON.stringify(legacy, null, 2)}\n`, {
        mode: 0o600,
      });

      const reopened = await openManagedLocalState(directory);
      try {
        expect(reopened.state).toEqual(current);
        expect(reopened.state).not.toHaveProperty('brokerPort');
      } finally {
        await reopened.release();
      }
      expect(JSON.parse(await readFile(statePath, 'utf8'))).toEqual(legacy);
    });

    it('does not replace corrupted or missing state alongside persisted data', async () => {
      const directory = path.join(temporary, 'data');
      const first = await openManagedLocalState(directory);
      await first.release();
      const statePath = path.join(directory, 'state.json');
      const original = await readFile(statePath, 'utf8');
      await writeFile(statePath, '{"schemaVersion":1}', { mode: 0o600 });
      await expect(openManagedLocalState(directory)).rejects.toThrow(
        'Invalid local state',
      );
      expect(await readFile(statePath, 'utf8')).toBe('{"schemaVersion":1}');
      await writeFile(statePath, original, { mode: 0o600 });
      await rm(statePath);
      await expect(openManagedLocalState(directory)).rejects.toThrow(
        'restore the original',
      );
      await expect(stat(statePath)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('rejects public credential files and symbolic-link data directories', async () => {
      const directory = path.join(temporary, 'data');
      const first = await openManagedLocalState(directory);
      await first.release();
      await chmod(path.join(directory, 'state.json'), 0o644);
      await expect(openManagedLocalState(directory)).rejects.toThrow(
        'mode 0600',
      );
      const link = path.join(temporary, 'link');
      await symlink(directory, link);
      await expect(openManagedLocalState(link)).rejects.toThrow(
        'symbolic link',
      );
    });

    it('creates a pre-upgrade snapshot on version change and records readiness separately from state.json', async () => {
      const directory = path.join(temporary, 'upgrade-data');
      const first = await openManagedLocalState(directory, {
        cliVersion: '0.29.0',
        runtimeFingerprint: 'sha256:v1',
      });
      expect(first.storageBackup.backupCreated).toBe(false);
      await writeFile(
        path.join(directory, 'database', 'managed.mv.db'),
        Buffer.from('H2-V1-DB'),
        { mode: 0o600 },
      );
      await first.markStartupReady();
      const stateBeforeUpgrade = await readFile(
        path.join(directory, 'state.json'),
        'utf8',
      );
      await first.release();

      const upgraded = await openManagedLocalState(directory, {
        cliVersion: '0.30.0',
        runtimeFingerprint: 'sha256:v2',
      });
      expect(upgraded.storageBackup.backupCreated).toBe(true);
      expect(upgraded.storageBackup.backupReason).toBe('version-upgrade');
      expect(upgraded.storageBackup.backupPath).toBeDefined();
      expect(await readFile(path.join(directory, 'state.json'), 'utf8')).toBe(
        stateBeforeUpgrade,
      );
      await upgraded.markStartupReady();
      await upgraded.release();

      const sameVersion = await openManagedLocalState(directory, {
        cliVersion: '0.30.0',
        runtimeFingerprint: 'sha256:v2',
      });
      expect(sameVersion.storageBackup.backupCreated).toBe(false);
      await sameVersion.release();
    });

    it('triggers a runtime-change snapshot when serverJarPath bytes change under the same CLI version', async () => {
      const directory = path.join(temporary, 'runtime-jar-data');
      const jarPath = path.join(temporary, 'server.jar');
      await writeFile(jarPath, Buffer.from('JAR-BUILD-1'), { mode: 0o600 });

      const first = await openManagedLocalState(directory, {
        cliVersion: '0.30.0',
        serverJarPath: jarPath,
      });
      await writeFile(
        path.join(directory, 'database', 'managed.mv.db'),
        Buffer.from('H2-RUNTIME-TEST'),
        { mode: 0o600 },
      );
      await first.markStartupReady();
      await first.release();

      // Same JAR bytes under same CLI version takes no snapshot.
      const unchanged = await openManagedLocalState(directory, {
        cliVersion: '0.30.0',
        serverJarPath: jarPath,
      });
      expect(unchanged.storageBackup.backupCreated).toBe(false);
      await unchanged.release();

      // Rewriting server.jar triggers runtime-change backup.
      await writeFile(jarPath, Buffer.from('JAR-BUILD-2-RECOMPILED'), {
        mode: 0o600,
      });
      const rebuilt = await openManagedLocalState(directory, {
        cliVersion: '0.30.0',
        serverJarPath: jarPath,
      });
      expect(rebuilt.storageBackup.backupCreated).toBe(true);
      expect(rebuilt.storageBackup.backupReason).toBe('runtime-change');
      expect(rebuilt.storageBackup.backupPath).toBeDefined();
      await rebuilt.release();
    });

    it('skips database/ in MySQL mode and refuses cross-backend or cross-catalog data directory reuse', async () => {
      temporary = await mkdtemp(path.join(os.tmpdir(), 'managed-local-mysql-'));
      const mysqlDir = path.join(temporary, 'mysql-data');
      const mysqlA = {
        engine: 'mysql' as const,
        url: 'jdbc:mysql://127.0.0.1:3306/qwen_a',
        username: 'qwen',
        password: 'pw',
        displayTarget: 'mysql://127.0.0.1:3306/qwen_a',
      };
      const mysqlB = {
        engine: 'mysql' as const,
        url: 'jdbc:mysql://127.0.0.1:3306/qwen_b',
        username: 'qwen',
        password: 'pw',
        displayTarget: 'mysql://127.0.0.1:3306/qwen_b',
      };

      const opened = await openManagedLocalState(mysqlDir, {
        cliVersion: '0.31.0',
        database: mysqlA,
      });
      expect(opened.storageBackup.backupCreated).toBe(false);
      await expect(
        stat(path.join(opened.directory, 'database')),
      ).rejects.toThrow();
      const meta = await opened.markStartupReady();
      expect(meta.databaseEngine).toBe('mysql');
      expect(meta.databaseTarget).toBe('mysql://127.0.0.1:3306/qwen_a');
      await opened.release();

      // Reopening with same MySQL target succeeds.
      const reopened = await openManagedLocalState(mysqlDir, {
        cliVersion: '0.31.0',
        database: mysqlA,
      });
      await reopened.release();

      // Switching to H2 on a MySQL-bound directory is rejected without creating database/.
      await expect(
        openManagedLocalState(mysqlDir, { cliVersion: '0.31.0' }),
      ).rejects.toThrow(/bound to MySQL/u);
      await expect(stat(path.join(mysqlDir, 'database'))).rejects.toThrow();

      // Switching to a different MySQL catalog on the same directory is rejected.
      await expect(
        openManagedLocalState(mysqlDir, {
          cliVersion: '0.31.0',
          database: mysqlB,
        }),
      ).rejects.toThrow(
        /bound to MySQL database mysql:\/\/127\.0\.0\.1:3306\/qwen_a/u,
      );

      // Opening an existing H2 directory in MySQL mode is rejected.
      const h2Dir = path.join(temporary, 'h2-data');
      const h2 = await openManagedLocalState(h2Dir, { cliVersion: '0.31.0' });
      await writeFile(
        path.join(h2.directory, 'database', 'managed.mv.db'),
        Buffer.from('H2-DATA'),
        { mode: 0o600 },
      );
      await h2.markStartupReady();
      await h2.release();

      await expect(
        openManagedLocalState(h2Dir, {
          cliVersion: '0.31.0',
          database: mysqlA,
        }),
      ).rejects.toThrow(/already belongs to an embedded H2 database/u);
    });
  },
);
