/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DISALLOWED_MYSQL_QUERY_PARAMS,
  isManagedLocalDatabaseSecretEnv,
  MANAGED_LOCAL_DB_PASSWORD_ENV,
  MANAGED_LOCAL_DB_PASSWORD_FILE_ENV,
  MANAGED_LOCAL_DB_URL_ENV,
  MANAGED_LOCAL_DB_USERNAME_ENV,
  readManagedLocalPasswordFile,
  resolveManagedLocalDatabaseConfig,
  validateAndFormatMySqlJdbcUrl,
} from './managed-local-database.js';

const SHARED_DENYLIST_FILE = path.resolve(
  import.meta.dirname,
  '../../../..',
  'packages/managed-agent-server/verification/src/test/resources/managed-local/mysql-disallowed-query-params.txt',
);

describe('managed-local MySQL database configuration', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'qwen-managed-local-db-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('keeps the Connector/J denylist identical to the list the Java profile enforces and rejects every entry', () => {
    const sharedBytes = readFileSync(SHARED_DENYLIST_FILE);
    // Pin the fixture bytes so deleting a key from the fixture and both
    // validator copies together cannot silently shrink the denylist.
    expect(createHash('sha256').update(sharedBytes).digest('hex')).toBe(
      'dd480101b856fc6590ba8af26d8d40fe6d7248b9fb1a52c2d0edea068196e7c6',
    );
    const shared = sharedBytes
      .toString('utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    expect(new Set(shared)).toEqual(new Set(DISALLOWED_MYSQL_QUERY_PARAMS));
    for (const parameter of shared) {
      for (const spelling of [parameter, parameter.toUpperCase()]) {
        expect(() =>
          validateAndFormatMySqlJdbcUrl(
            `jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?useSSL=false&${spelling}=x`,
          ),
        ).toThrow(`disallows query parameter "${parameter}"`);
      }
    }
  });

  describe('validateAndFormatMySqlJdbcUrl', () => {
    it('accepts loopback, remote, multi-host, IPv6, and mysql+srv URLs and strips query params in displayTarget', () => {
      expect(
        validateAndFormatMySqlJdbcUrl(
          'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?useSSL=false&allowPublicKeyRetrieval=true',
        ),
      ).toEqual({
        url: 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?useSSL=false&allowPublicKeyRetrieval=true',
        displayTarget: 'mysql://127.0.0.1:3306/qwen_managed_agent',
      });

      expect(
        validateAndFormatMySqlJdbcUrl(
          'jdbc:mysql://DB.Example.Internal:3306,DB2.Example.Internal:3307/Managed_Prod',
        ),
      ).toEqual({
        url: 'jdbc:mysql://DB.Example.Internal:3306,DB2.Example.Internal:3307/Managed_Prod',
        displayTarget:
          'mysql://db.example.internal:3306,db2.example.internal:3307/Managed_Prod',
      });

      expect(
        validateAndFormatMySqlJdbcUrl('jdbc:mysql://[::1]:3306/qwen_local'),
      ).toEqual({
        url: 'jdbc:mysql://[::1]:3306/qwen_local',
        displayTarget: 'mysql://[::1]:3306/qwen_local',
      });

      expect(
        validateAndFormatMySqlJdbcUrl(
          'jdbc:mysql+srv://mysql.example.internal/qwen_managed_agent',
        ),
      ).toEqual({
        url: 'jdbc:mysql+srv://mysql.example.internal/qwen_managed_agent',
        displayTarget: 'mysql+srv://mysql.example.internal/qwen_managed_agent',
      });

      expect(
        validateAndFormatMySqlJdbcUrl(
          'jdbc:mysql://127.0.0.1:3306/alpha%2Bbeta',
        ),
      ).toEqual({
        url: 'jdbc:mysql://127.0.0.1:3306/alpha%2Bbeta',
        displayTarget: 'mysql://127.0.0.1:3306/alpha+beta',
      });
    });

    it('rejects target-changing query parameters and raw plus in the catalog', () => {
      for (const badUrl of [
        'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?dbname=other',
        'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?%64bname=other',
        'jdbc:mysql://127.0.0.1/qwen_managed_agent?port=3307',
        'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?host=other',
        'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?address=other:3306',
        'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?dnsSrv=true',
        'jdbc:mysql://127.0.0.1:3306/alpha+beta',
        'jdbc:mysql://127.0.0.1:3306/${DB_CATALOG}',
        'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?sessionVariables=${SQL_MODE}',
      ]) {
        expect(() => validateAndFormatMySqlJdbcUrl(badUrl)).toThrow(
          /disallows query parameter|cannot contain a raw|cannot contain unresolved Spring placeholders/u,
        );
      }
      expect(
        validateAndFormatMySqlJdbcUrl('jdbc:mysql://127.0.0.1:3306/alpha$beta'),
      ).toEqual({
        url: 'jdbc:mysql://127.0.0.1:3306/alpha$beta',
        displayTarget: 'mysql://127.0.0.1:3306/alpha$beta',
      });
    });

    it.each([
      ['non-MySQL scheme', 'jdbc:postgresql://127.0.0.1:5432/qwen'],
      ['H2 URL', 'jdbc:h2:mem:test'],
      [
        'embedded authority credentials',
        'jdbc:mysql://user:secret@127.0.0.1:3306/qwen_managed_agent',
      ],
      [
        'embedded query password',
        'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?password=secret',
      ],
      [
        'percent-encoded query password',
        'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?%70assword=secret',
      ],
      [
        'embedded query user',
        'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?user=root',
      ],
      [
        'autoDeserialize',
        'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?autoDeserialize=true',
      ],
      [
        'percent-encoded autoDeserialize',
        'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?%61utoDeserialize=true',
      ],
      [
        'queryInterceptors',
        'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?queryInterceptors=com.evil.Hook',
      ],
      [
        'allowLoadLocalInfile',
        'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?allowLoadLocalInfile=true',
      ],
      [
        'socketFactory',
        'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?socketFactory=com.evil.Socket',
      ],
      [
        'propertiesTransform',
        'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?propertiesTransform=com.evil.Transform',
      ],
      [
        'loadBalanceExceptionChecker',
        'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?loadBalanceExceptionChecker=com.evil.Checker',
      ],
      ['encoded slash in catalog', 'jdbc:mysql://127.0.0.1:3306/qwen%2Fother'],
      [
        'encoded question mark in catalog',
        'jdbc:mysql://127.0.0.1:3306/qwen%3Fother',
      ],
      ['encoded hash in catalog', 'jdbc:mysql://127.0.0.1:3306/qwen%23other'],
      [
        'encoded C1 control in catalog',
        'jdbc:mysql://127.0.0.1:3306/qwen%C2%9Bother',
      ],
      ['encoded NUL in catalog', 'jdbc:mysql://127.0.0.1:3306/qwen%00null'],
      ['encoded newline in catalog', 'jdbc:mysql://127.0.0.1:3306/qwen%0Aline'],
      [
        'authority key-value injection',
        'jdbc:mysql://address=(host=127.0.0.1)(autoDeserialize=true)/qwen',
      ],
      ['missing database name', 'jdbc:mysql://127.0.0.1:3306'],
      ['empty database name', 'jdbc:mysql://127.0.0.1:3306/'],
      ['system catalog mysql', 'jdbc:mysql://127.0.0.1:3306/mysql'],
      [
        'system catalog information_schema',
        'jdbc:mysql://127.0.0.1:3306/information_schema',
      ],
      [
        'system catalog performance_schema',
        'jdbc:mysql://127.0.0.1:3306/performance_schema',
      ],
      ['system catalog sys', 'jdbc:mysql://127.0.0.1:3306/sys'],
      ['port 0', 'jdbc:mysql://127.0.0.1:0/qwen_managed_agent'],
      ['port out of range', 'jdbc:mysql://127.0.0.1:70000/qwen_managed_agent'],
      [
        'mysql+srv with port',
        'jdbc:mysql+srv://mysql.example.internal:3306/qwen_managed_agent',
      ],
      ['fragment', 'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent#frag'],
      ['whitespace', 'jdbc:mysql://127.0.0.1:3306/qwen managed'],
      ['bad percent escape', 'jdbc:mysql://127.0.0.1:3306/qwen%ZZ'],
      [
        'malformed UTF-8 byte in catalog',
        'jdbc:mysql://127.0.0.1:3306/qwen%FFbad',
      ],
      [
        'overlong UTF-8 in catalog',
        'jdbc:mysql://127.0.0.1:3306/qwen%C0%AFslash',
      ],
      [
        'UTF-8 surrogate in catalog',
        'jdbc:mysql://127.0.0.1:3306/qwen%ED%A0%80surrogate',
      ],
      ['truncated UTF-8 in catalog', 'jdbc:mysql://127.0.0.1:3306/qwen%C3%28'],
      [
        'malformed UTF-8 byte in query key',
        'jdbc:mysql://127.0.0.1:3306/qwen?%FF=x',
      ],
      [
        'UTF-8 surrogate in query key',
        'jdbc:mysql://127.0.0.1:3306/qwen?%ED%A0%80=x',
      ],
      [
        'overlong UTF-8 in query key',
        'jdbc:mysql://127.0.0.1:3306/qwen?%C0%AF=x',
      ],
    ])('rejects %s', (_label, badUrl) => {
      expect(() => validateAndFormatMySqlJdbcUrl(badUrl)).toThrow();
    });
  });

  describe('readManagedLocalPasswordFile', () => {
    it('reads an owner-only password file and trims only one trailing newline', async () => {
      const pwFile = path.join(tempDir, 'mysql.pw');
      await writeFile(pwFile, '  s3cr3t! \n', { mode: 0o600 });
      await chmod(pwFile, 0o600);
      expect(await readManagedLocalPasswordFile(pwFile)).toBe('  s3cr3t! ');
    });

    it('expands ~/ relative to homeDir', async () => {
      const pwFile = path.join(tempDir, 'mysql.pw');
      await writeFile(pwFile, 'home-secret\r\n', { mode: 0o600 });
      await chmod(pwFile, 0o600);
      expect(
        await readManagedLocalPasswordFile('~/mysql.pw', { homeDir: tempDir }),
      ).toBe('home-secret');
    });

    it('refuses group/world-readable password files and symbolic links', async () => {
      const worldFile = path.join(tempDir, 'world.pw');
      await writeFile(worldFile, 'secret\n', { mode: 0o644 });
      await chmod(worldFile, 0o644);
      await expect(
        readManagedLocalPasswordFile(worldFile, { platform: 'darwin' }),
      ).rejects.toThrow(/owner-only permissions/u);

      const goodFile = path.join(tempDir, 'good.pw');
      await writeFile(goodFile, 'secret\n', { mode: 0o600 });
      await chmod(goodFile, 0o600);
      const linkFile = path.join(tempDir, 'link.pw');
      await symlink(goodFile, linkFile);
      await expect(readManagedLocalPasswordFile(linkFile)).rejects.toThrow(
        /symbolic link/u,
      );
    });
  });

  describe('resolveManagedLocalDatabaseConfig', () => {
    it('defaults to embedded H2 when no MySQL configuration is present', async () => {
      const config = await resolveManagedLocalDatabaseConfig(
        {},
        { env: {}, readSettings: () => undefined },
      );
      expect(config).toEqual({ engine: 'h2' });
    });

    it('ignores ambient SPRING_DATASOURCE_* and allows clearing env vars back to H2', async () => {
      const config = await resolveManagedLocalDatabaseConfig(
        {},
        {
          env: {
            SPRING_DATASOURCE_URL: 'jdbc:mysql://foreign:3306/prod',
            SPRING_DATASOURCE_USERNAME: 'prod',
            SPRING_DATASOURCE_PASSWORD: 'secret',
            [MANAGED_LOCAL_DB_URL_ENV]: '',
            [MANAGED_LOCAL_DB_USERNAME_ENV]: '',
            [MANAGED_LOCAL_DB_PASSWORD_ENV]: '',
          },
          readSettings: () => undefined,
        },
      );
      expect(config).toEqual({ engine: 'h2' });
    });

    it('fails closed when credentials are given without a database URL', async () => {
      await expect(
        resolveManagedLocalDatabaseConfig(
          { databaseUsername: 'qwen' },
          { env: {}, readSettings: () => undefined },
        ),
      ).rejects.toThrow(/without a database URL/u);

      await expect(
        resolveManagedLocalDatabaseConfig(
          {},
          {
            env: { [MANAGED_LOCAL_DB_PASSWORD_ENV]: 'secret' },
            readSettings: () => undefined,
          },
        ),
      ).rejects.toThrow(/without a database URL/u);

      await expect(
        resolveManagedLocalDatabaseConfig(
          {},
          {
            env: {},
            readSettings: () => ({ passwordEnv: 'MY_DB_PASS' }),
          },
        ),
      ).rejects.toThrow(/without a database URL/u);
    });

    it('enforces CLI > env > settings precedence and resolves passwordEnv / passwordFile', async () => {
      const cliPwFile = path.join(tempDir, 'cli.pw');
      const envPwFile = path.join(tempDir, 'env.pw');
      const settingsPwFile = path.join(tempDir, 'settings.pw');
      for (const [filePath, value] of [
        [cliPwFile, 'cli-pass\n'],
        [envPwFile, 'env-pass\n'],
        [settingsPwFile, 'settings-pass\n'],
      ] as const) {
        await writeFile(filePath, value, { mode: 0o600 });
        await chmod(filePath, 0o600);
      }

      // Settings layer with passwordEnv
      const fromSettingsEnv = await resolveManagedLocalDatabaseConfig(
        {},
        {
          env: { MY_LOCAL_MYSQL_PASS: 'from-settings-env' },
          readSettings: () => ({
            url: 'jdbc:mysql://127.0.0.1:3306/settings_db',
            username: 'settings_user',
            passwordEnv: 'MY_LOCAL_MYSQL_PASS',
          }),
        },
      );
      expect(fromSettingsEnv).toEqual({
        engine: 'mysql',
        url: 'jdbc:mysql://127.0.0.1:3306/settings_db',
        username: 'settings_user',
        password: 'from-settings-env',
        displayTarget: 'mysql://127.0.0.1:3306/settings_db',
        passwordEnvName: 'MY_LOCAL_MYSQL_PASS',
        passwordSourceConfigured: true,
      });
      expect(
        isManagedLocalDatabaseSecretEnv(
          'MY_LOCAL_MYSQL_PASS',
          fromSettingsEnv,
          'linux',
        ),
      ).toBe(true);
      expect(
        isManagedLocalDatabaseSecretEnv(
          'my_local_mysql_pass',
          fromSettingsEnv,
          'linux',
        ),
      ).toBe(false);
      expect(
        isManagedLocalDatabaseSecretEnv(
          'my_local_mysql_pass',
          fromSettingsEnv,
          'win32',
        ),
      ).toBe(true);
      expect(
        isManagedLocalDatabaseSecretEnv('PATH', fromSettingsEnv, 'linux'),
      ).toBe(false);

      // Env layer overrides settings (even if settings.passwordEnv is unset)
      const fromEnv = await resolveManagedLocalDatabaseConfig(
        {},
        {
          env: {
            [MANAGED_LOCAL_DB_URL_ENV]: 'jdbc:mysql://127.0.0.1:3306/env_db',
            [MANAGED_LOCAL_DB_USERNAME_ENV]: 'env_user',
            [MANAGED_LOCAL_DB_PASSWORD_FILE_ENV]: envPwFile,
          },
          readSettings: () => ({
            url: 'jdbc:mysql://127.0.0.1:3306/settings_db',
            username: 'settings_user',
            passwordEnv: 'UNSET_SHOULD_NOT_BE_READ',
          }),
        },
      );
      expect(fromEnv).toEqual({
        engine: 'mysql',
        url: 'jdbc:mysql://127.0.0.1:3306/env_db',
        username: 'env_user',
        password: 'env-pass',
        displayTarget: 'mysql://127.0.0.1:3306/env_db',
        passwordEnvName: 'UNSET_SHOULD_NOT_BE_READ',
        passwordSourceConfigured: true,
      });
      expect(
        isManagedLocalDatabaseSecretEnv(
          'UNSET_SHOULD_NOT_BE_READ',
          fromEnv,
          'linux',
        ),
      ).toBe(true);

      // A higher-priority CLI password keeps the configured secret name so the
      // lower-priority credential is still scrubbed from child environments.
      const cliOverridesSettingsPasswordEnv =
        await resolveManagedLocalDatabaseConfig(
          {
            databaseUrl: 'jdbc:mysql://127.0.0.1:3306/cli_db',
            databaseUsername: 'cli_user',
            databasePassword: 'cli-wins-pass',
          },
          {
            env: { OLD_MYSQL_PASSWORD: 'old-settings-secret' },
            readSettings: () => ({
              url: 'jdbc:mysql://127.0.0.1:3306/settings_db',
              username: 'settings_user',
              passwordEnv: 'OLD_MYSQL_PASSWORD',
            }),
          },
        );
      expect(cliOverridesSettingsPasswordEnv).toMatchObject({
        password: 'cli-wins-pass',
        passwordEnvName: 'OLD_MYSQL_PASSWORD',
      });
      expect(
        isManagedLocalDatabaseSecretEnv(
          'OLD_MYSQL_PASSWORD',
          cliOverridesSettingsPasswordEnv,
          'linux',
        ),
      ).toBe(true);

      // CLI layer overrides env and settings
      const fromCli = await resolveManagedLocalDatabaseConfig(
        {
          databaseUrl: 'jdbc:mysql://db.example.com:3306/cli_db',
          databaseUsername: 'cli_user',
          databasePasswordFile: cliPwFile,
        },
        {
          env: {
            [MANAGED_LOCAL_DB_URL_ENV]: 'jdbc:mysql://127.0.0.1:3306/env_db',
            [MANAGED_LOCAL_DB_USERNAME_ENV]: 'env_user',
            [MANAGED_LOCAL_DB_PASSWORD_ENV]: 'env-raw-pass',
          },
          readSettings: () => ({
            url: 'jdbc:mysql://127.0.0.1:3306/settings_db',
            username: 'settings_user',
            passwordFile: settingsPwFile,
          }),
        },
      );
      expect(fromCli).toEqual({
        engine: 'mysql',
        url: 'jdbc:mysql://db.example.com:3306/cli_db',
        username: 'cli_user',
        password: 'cli-pass',
        displayTarget: 'mysql://db.example.com:3306/cli_db',
        passwordSourceConfigured: true,
      });

      // Explicit empty CLI password overrides env/settings password
      const emptyCliPass = await resolveManagedLocalDatabaseConfig(
        { databasePassword: '' },
        {
          env: { [MANAGED_LOCAL_DB_PASSWORD_ENV]: 'env-pass' },
          readSettings: () => ({
            url: 'jdbc:mysql://127.0.0.1:3306/local_dev',
            username: 'root',
            password: 'settings-pass',
          }),
        },
      );
      expect(emptyCliPass).toMatchObject({
        engine: 'mysql',
        password: '',
        passwordSourceConfigured: true,
      });
    });

    it('rejects NUL bytes in the resolved password and distinguishes explicit empty sources from omitted ones', async () => {
      const base = {
        url: 'jdbc:mysql://127.0.0.1:3306/app',
        username: 'qwen',
      };
      const utf16File = path.join(tempDir, 'utf16.pw');
      await writeFile(utf16File, Buffer.from('secret-pw\n', 'utf16le'), {
        mode: 0o600,
      });
      await chmod(utf16File, 0o600);

      const fromFile = await resolveManagedLocalDatabaseConfig(
        {
          databaseUrl: base.url,
          databaseUsername: base.username,
          databasePasswordFile: utf16File,
        },
        { env: {}, readSettings: () => undefined },
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(fromFile).toBeInstanceOf(Error);
      expect((fromFile as Error).message).toMatch(
        /must not contain NUL bytes/u,
      );
      expect((fromFile as Error).message).not.toContain('secret-pw');

      const fromSettings = await resolveManagedLocalDatabaseConfig(
        {},
        {
          env: {},
          readSettings: () => ({ ...base, password: 'bad\0secret' }),
        },
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(fromSettings).toBeInstanceOf(Error);
      expect((fromSettings as Error).message).toMatch(
        /must not contain NUL bytes/u,
      );
      expect((fromSettings as Error).message).not.toContain('bad');

      await expect(
        resolveManagedLocalDatabaseConfig(
          {},
          {
            env: {
              [MANAGED_LOCAL_DB_URL_ENV]: base.url,
              [MANAGED_LOCAL_DB_USERNAME_ENV]: base.username,
              [MANAGED_LOCAL_DB_PASSWORD_ENV]: 'env\0secret',
            },
            readSettings: () => undefined,
          },
        ),
      ).rejects.toThrow(/must not contain NUL bytes/u);

      const explicitEmpty = await resolveManagedLocalDatabaseConfig(
        {},
        {
          env: {
            [MANAGED_LOCAL_DB_URL_ENV]: base.url,
            [MANAGED_LOCAL_DB_USERNAME_ENV]: base.username,
            [MANAGED_LOCAL_DB_PASSWORD_ENV]: '',
          },
          readSettings: () => undefined,
        },
      );
      expect(explicitEmpty).toMatchObject({
        engine: 'mysql',
        password: '',
        passwordSourceConfigured: true,
      });

      const omitted = await resolveManagedLocalDatabaseConfig(
        {},
        { env: {}, readSettings: () => base },
      );
      expect(omitted).toMatchObject({
        engine: 'mysql',
        password: '',
        passwordSourceConfigured: false,
      });
    });

    it('rejects unset passwordEnv, conflicting password sources, missing username, and malformed settings', async () => {
      await expect(
        resolveManagedLocalDatabaseConfig(
          {},
          {
            env: {},
            readSettings: () => ({
              url: 'jdbc:mysql://127.0.0.1:3306/app',
              username: 'qwen',
              passwordEnv: 'MISSING_PW_VAR',
            }),
          },
        ),
      ).rejects.toThrow(/MISSING_PW_VAR.*is not set/u);

      await expect(
        resolveManagedLocalDatabaseConfig(
          {
            databaseUrl: 'jdbc:mysql://127.0.0.1:3306/app',
            databaseUsername: 'qwen',
            databasePassword: 'a',
            databasePasswordFile: '/tmp/b',
          },
          { env: {}, readSettings: () => undefined },
        ),
      ).rejects.toThrow(/cannot be used together/u);

      await expect(
        resolveManagedLocalDatabaseConfig(
          {},
          {
            env: {
              [MANAGED_LOCAL_DB_URL_ENV]: 'jdbc:mysql://127.0.0.1:3306/app',
              [MANAGED_LOCAL_DB_USERNAME_ENV]: 'qwen',
              [MANAGED_LOCAL_DB_PASSWORD_ENV]: 'a',
              [MANAGED_LOCAL_DB_PASSWORD_FILE_ENV]: '/tmp/b',
            },
            readSettings: () => undefined,
          },
        ),
      ).rejects.toThrow(/cannot be used together/u);

      await expect(
        resolveManagedLocalDatabaseConfig(
          {},
          {
            env: {},
            readSettings: () => ({
              url: 'jdbc:mysql://127.0.0.1:3306/app',
              username: 'qwen',
              password: 'a',
              passwordEnv: 'B',
            }),
          },
        ),
      ).rejects.toThrow(/mutually exclusive/u);

      await expect(
        resolveManagedLocalDatabaseConfig(
          { databaseUrl: 'jdbc:mysql://127.0.0.1:3306/app' },
          { env: {}, readSettings: () => undefined },
        ),
      ).rejects.toThrow(/requires a username/u);

      await expect(
        resolveManagedLocalDatabaseConfig(
          {},
          { env: {}, readSettings: () => ({ url: 123 }) },
        ),
      ).rejects.toThrow(/must be a string/u);

      await expect(
        resolveManagedLocalDatabaseConfig(
          {},
          { env: {}, readSettings: () => ({ extraKey: 'x' }) },
        ),
      ).rejects.toThrow(/Unknown property/u);

      await expect(
        resolveManagedLocalDatabaseConfig(
          {},
          {
            env: {},
            readSettings: () => ({
              url: 'jdbc:mysql://127.0.0.1:3306/app',
              username: 'qwen',
              passwordEnv: '   ',
            }),
          },
        ),
      ).rejects.toThrow(/valid environment variable name/u);

      await expect(
        resolveManagedLocalDatabaseConfig(
          {},
          {
            env: {},
            readSettings: () => ({
              url: 'jdbc:mysql://127.0.0.1:3306/app',
              username: 'qwen',
              passwordFile: '   ',
            }),
          },
        ),
      ).rejects.toThrow(/passwordFile.*must not be empty/u);
    });
  });
});
