/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants as fsConstants } from 'node:fs';
import { open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadSettings } from '@qwen-code/settings/config/settings.js';

export const MANAGED_LOCAL_DB_URL_ENV = 'QWEN_MANAGED_LOCAL_DB_URL';
export const MANAGED_LOCAL_DB_USERNAME_ENV = 'QWEN_MANAGED_LOCAL_DB_USERNAME';
export const MANAGED_LOCAL_DB_PASSWORD_ENV = 'QWEN_MANAGED_LOCAL_DB_PASSWORD';
export const MANAGED_LOCAL_DB_PASSWORD_FILE_ENV =
  'QWEN_MANAGED_LOCAL_DB_PASSWORD_FILE';

export const MANAGED_LOCAL_MYSQL_DRIVER = 'com.mysql.cj.jdbc.Driver';

const MYSQL_URL_PREFIXES = ['jdbc:mysql://', 'jdbc:mysql+srv://'] as const;
const SYSTEM_CATALOGS = new Set([
  'mysql',
  'sys',
  'information_schema',
  'performance_schema',
]);
export const DISALLOWED_MYSQL_QUERY_PARAMS: ReadonlySet<string> = new Set([
  'user',
  'password',
  'autodeserialize',
  'queryinterceptors',
  'statementinterceptors',
  'allowloadlocalinfile',
  'allowurlinlocalinfile',
  'allowloadlocalinfileinpath',
  'socketfactory',
  'authenticationplugins',
  'defaultauthenticationplugin',
  'authenticationwebauthncallbackhandler',
  'authenticationopenidconnectcallbackhandler',
  'logger',
  'profilereventhandler',
  'clientinfoprovider',
  'serverconfigcachefactory',
  'parseinfocachefactory',
  'queryinfocachefactory',
  'exceptioninterceptors',
  'connectionlifecycleinterceptors',
  'propertiestransform',
  'loadbalanceexceptionchecker',
  'loadbalancestrategy',
  'ha.loadbalancestrategy',
  'haloadbalancestrategy',
  'serverrsapublickeyfile',
  'trustcertificatekeystoreurl',
  'clientcertificatekeystoreurl',
  'ociconfigfile',
  'idtokenfile',
  'password1',
  'password2',
  'password3',
  'protocol',
  'path',
  'namedpipepath',
  'host',
  'port',
  'dbname',
  'address',
  'dnssrv',
]);
const HOST_PORT_PATTERN = /^[A-Za-z0-9._-]+(?::([0-9]{1,5}))?$/u;
const IPV6_PORT_PATTERN = /^\[[0-9A-Fa-f:.]+\](?::([0-9]{1,5}))?$/u;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const MAX_PASSWORD_FILE_BYTES = 16 * 1024;

export type ManagedLocalDatabaseEngine = 'h2' | 'mysql';

export interface ManagedLocalDatabaseCliInput {
  databaseUrl?: string;
  databaseUsername?: string;
  databasePassword?: string;
  databasePasswordFile?: string;
}

export interface ManagedLocalDatabaseSettings {
  url?: string;
  username?: string;
  password?: string;
  passwordEnv?: string;
  passwordFile?: string;
}

export type ManagedLocalDatabaseConfig =
  | {
      readonly engine: 'h2';
    }
  | {
      readonly engine: 'mysql';
      readonly url: string;
      readonly username: string;
      readonly password: string;
      readonly displayTarget: string;
      readonly passwordEnvName?: string;
      readonly passwordSourceConfigured: boolean;
    };

export function isManagedLocalDatabaseSecretEnv(
  name: string,
  database: ManagedLocalDatabaseConfig,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (database.engine !== 'mysql' || !database.passwordEnvName) {
    return false;
  }
  return platform === 'win32'
    ? name.toUpperCase() === database.passwordEnvName.toUpperCase()
    : name === database.passwordEnvName;
}

export function isManagedLocalDatabaseEnvKey(
  name: string,
  database: ManagedLocalDatabaseConfig,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normalized = name.replace(/\./g, '_').toUpperCase();
  return (
    normalized.startsWith('QWEN_MANAGED_LOCAL_DB_') ||
    normalized.startsWith('SPRING_DATASOURCE_') ||
    isManagedLocalDatabaseSecretEnv(name, database, platform)
  );
}

export function managedLocalDatabaseEnvExclusionSpec(
  database: ManagedLocalDatabaseConfig,
): { prefixes: string[]; names: string[] } {
  return {
    prefixes: ['QWEN_MANAGED_LOCAL_DB_', 'SPRING_DATASOURCE_'],
    names:
      database.engine === 'mysql' && database.passwordEnvName
        ? [database.passwordEnvName]
        : [],
  };
}

export interface ResolveManagedLocalDatabaseDeps {
  env?: NodeJS.ProcessEnv;
  readSettings?: () => unknown;
  homeDir?: string;
  platform?: NodeJS.Platform;
  cwd?: string;
}

function containsControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function decodePercentStrict(value: string, label: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new Error(
      `Managed local MySQL URL has invalid percent-encoding in ${label}.`,
    );
  }
}

export function validateAndFormatMySqlJdbcUrl(rawUrl: string): {
  url: string;
  displayTarget: string;
} {
  if (!rawUrl) {
    throw new Error('Managed local MySQL URL must not be empty.');
  }
  for (let i = 0; i < rawUrl.length; i += 1) {
    const code = rawUrl.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      throw new Error(
        'Managed local MySQL URL cannot contain whitespace or control characters.',
      );
    }
  }
  if (rawUrl.includes('${')) {
    throw new Error(
      "Managed local MySQL URL cannot contain unresolved Spring placeholders ('${...}').",
    );
  }
  const prefix = MYSQL_URL_PREFIXES.find((candidate) =>
    rawUrl.startsWith(candidate),
  );
  if (!prefix) {
    throw new Error(
      'Managed local MySQL URL must start with jdbc:mysql:// or jdbc:mysql+srv://.',
    );
  }
  const rest = rawUrl.slice(prefix.length);
  if (rest.includes('#')) {
    throw new Error("Managed local MySQL URL cannot contain a '#' fragment.");
  }
  const queryIndex = rest.indexOf('?');
  const authorityAndPath = queryIndex < 0 ? rest : rest.slice(0, queryIndex);
  const query = queryIndex < 0 ? '' : rest.slice(queryIndex + 1);
  const slashIndex = authorityAndPath.indexOf('/');
  if (slashIndex <= 0) {
    throw new Error(
      'Managed local MySQL URL must include both host and database name (for example jdbc:mysql://127.0.0.1:3306/qwen_managed_agent).',
    );
  }
  const authority = authorityAndPath.slice(0, slashIndex);
  const rawCatalog = authorityAndPath.slice(slashIndex + 1);

  if (authority.includes('@')) {
    throw new Error(
      'Managed local MySQL URL must not embed credentials; configure username and password separately via --managed-db-username/--managed-db-password, QWEN_MANAGED_LOCAL_DB_*, or managed.database.',
    );
  }
  const srv = prefix === 'jdbc:mysql+srv://';
  const hosts = authority.split(',');
  if (srv && hosts.length !== 1) {
    throw new Error(
      'Managed local jdbc:mysql+srv:// URL accepts a single SRV host.',
    );
  }
  for (const host of hosts) {
    const match = host.startsWith('[')
      ? IPV6_PORT_PATTERN.exec(host)
      : HOST_PORT_PATTERN.exec(host);
    if (!match) {
      throw new Error(
        'Managed local MySQL URL contains an invalid host specification.',
      );
    }
    const portGroup = match[1];
    if (portGroup !== undefined) {
      if (srv) {
        throw new Error(
          'Managed local jdbc:mysql+srv:// URL cannot include a port.',
        );
      }
      const port = Number.parseInt(portGroup, 10);
      if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
        throw new Error(
          'Managed local MySQL URL port must be between 1 and 65535.',
        );
      }
    }
  }

  if (!rawCatalog || rawCatalog.includes('/')) {
    throw new Error(
      'Managed local MySQL URL must specify a single non-empty database name.',
    );
  }
  if (rawCatalog.includes('+')) {
    throw new Error(
      "Managed local MySQL URL database name cannot contain a raw '+' because Connector/J decodes it as a space; use %2B for a literal plus.",
    );
  }
  const decodedCatalog = decodePercentStrict(rawCatalog, 'database name');
  if (
    !decodedCatalog ||
    decodedCatalog.includes('/') ||
    decodedCatalog.includes('?') ||
    decodedCatalog.includes('#') ||
    containsControlOrWhitespace(decodedCatalog)
  ) {
    throw new Error(
      "Managed local MySQL URL database name cannot be empty or contain '/', '?', '#', whitespace, or control characters.",
    );
  }
  if (SYSTEM_CATALOGS.has(decodedCatalog.toLowerCase())) {
    throw new Error(
      `Managed local MySQL URL cannot target MySQL system catalog "${decodedCatalog}".`,
    );
  }

  if (queryIndex >= 0 && query.length > 0) {
    for (const pair of query.split('&')) {
      if (!pair) continue;
      const eq = pair.indexOf('=');
      const rawKey = eq < 0 ? pair : pair.slice(0, eq);
      const decodedKey = decodePercentStrict(rawKey, 'query parameter');
      const normalizedRaw = rawKey.trim().toLowerCase();
      const normalizedDecoded = decodedKey.trim().toLowerCase();
      if (
        DISALLOWED_MYSQL_QUERY_PARAMS.has(normalizedRaw) ||
        DISALLOWED_MYSQL_QUERY_PARAMS.has(normalizedDecoded)
      ) {
        throw new Error(
          `Managed local MySQL URL disallows query parameter "${normalizedDecoded}".`,
        );
      }
    }
  }

  const scheme = srv ? 'mysql+srv' : 'mysql';
  const normalizedAuthority = hosts.map((host) => host.toLowerCase()).join(',');
  return {
    url: rawUrl,
    displayTarget: `${scheme}://${normalizedAuthority}/${decodedCatalog}`,
  };
}

function expandHomePrefix(rawPath: string, homeDir: string): string {
  if (rawPath === '~') {
    return homeDir;
  }
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

export async function readManagedLocalPasswordFile(
  rawPath: string,
  options: {
    homeDir?: string;
    platform?: NodeJS.Platform;
    cwd?: string;
  } = {},
): Promise<string> {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error(
      'Managed local MySQL password file path must not be empty.',
    );
  }
  const homeDir = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const resolved = path.resolve(
    options.cwd ?? process.cwd(),
    expandHomePrefix(trimmed, homeDir),
  );
  const openFlags =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);

  let handle;
  try {
    handle = await open(resolved, openFlags);
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code)
        : '';
    if (code === 'ELOOP') {
      throw new Error(
        `Managed local MySQL password file cannot be a symbolic link: ${resolved}`,
      );
    }
    if (code === 'ENOENT') {
      throw new Error(
        `Managed local MySQL password file does not exist: ${resolved}`,
      );
    }
    throw new Error(
      `Cannot read Managed local MySQL password file (${resolved}): ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(
        `Managed local MySQL password file must be a regular file: ${resolved}`,
      );
    }
    if (info.size > MAX_PASSWORD_FILE_BYTES) {
      throw new Error(
        `Managed local MySQL password file exceeds ${MAX_PASSWORD_FILE_BYTES} bytes: ${resolved}`,
      );
    }
    if (platform !== 'win32' && (info.mode & 0o077) !== 0) {
      throw new Error(
        `Managed local MySQL password file must have owner-only permissions (for example chmod 600 ${resolved}).`,
      );
    }
    const content = await handle.readFile({ encoding: 'utf8' });
    return content.replace(/\r?\n$/u, '');
  } finally {
    await handle.close().catch(() => {});
  }
}

function readConfiguredManagedDatabaseSettings(): unknown {
  const { merged } = loadSettings(process.cwd(), {
    consumeCorruptionEnvVars: false,
    skipLoadEnvironment: true,
    skipWorkspaceSettings: true,
    workspaceTrusted: false,
  });
  return merged.managed?.database;
}

function parseManagedDatabaseSettings(
  raw: unknown,
): ManagedLocalDatabaseSettings | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(
      'Setting "managed.database" must be an object with optional url, username, password, passwordEnv, and passwordFile string fields.',
    );
  }
  const record = raw as Record<string, unknown>;
  const allowedKeys = new Set([
    'url',
    'username',
    'password',
    'passwordEnv',
    'passwordFile',
  ]);
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `Unknown property "managed.database.${key}". Supported keys: url, username, password, passwordEnv, passwordFile.`,
      );
    }
    const value = record[key];
    if (value !== undefined && typeof value !== 'string') {
      throw new Error(`Setting "managed.database.${key}" must be a string.`);
    }
  }
  return record as ManagedLocalDatabaseSettings;
}

function nonEmptyTrimmed(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export async function resolveManagedLocalDatabaseConfig(
  cli: ManagedLocalDatabaseCliInput = {},
  deps: ResolveManagedLocalDatabaseDeps = {},
): Promise<ManagedLocalDatabaseConfig> {
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? os.homedir();
  const platform = deps.platform ?? process.platform;
  const cwd = deps.cwd ?? process.cwd();
  const settings = parseManagedDatabaseSettings(
    (deps.readSettings ?? readConfiguredManagedDatabaseSettings)(),
  );

  if (cli.databaseUrl !== undefined && cli.databaseUrl.trim().length === 0) {
    throw new Error('--managed-db-url must not be empty.');
  }
  if (
    cli.databaseUsername !== undefined &&
    cli.databaseUsername.trim().length === 0
  ) {
    throw new Error('--managed-db-username must not be empty.');
  }
  if (
    cli.databasePasswordFile !== undefined &&
    cli.databasePasswordFile.trim().length === 0
  ) {
    throw new Error('--managed-db-password-file must not be empty.');
  }
  if (
    cli.databasePassword !== undefined &&
    cli.databasePasswordFile !== undefined
  ) {
    throw new Error(
      '--managed-db-password and --managed-db-password-file cannot be used together.',
    );
  }

  const cliUrl = nonEmptyTrimmed(cli.databaseUrl);
  const envUrl = nonEmptyTrimmed(env[MANAGED_LOCAL_DB_URL_ENV]);
  const settingsUrl = nonEmptyTrimmed(settings?.url);
  const rawUrl = cliUrl ?? envUrl ?? settingsUrl;

  if (!rawUrl) {
    const hasPartialCli =
      cli.databaseUsername !== undefined ||
      cli.databasePassword !== undefined ||
      cli.databasePasswordFile !== undefined;
    const hasPartialEnv =
      nonEmptyTrimmed(env[MANAGED_LOCAL_DB_USERNAME_ENV]) !== undefined ||
      (env[MANAGED_LOCAL_DB_PASSWORD_ENV] !== undefined &&
        env[MANAGED_LOCAL_DB_PASSWORD_ENV].length > 0) ||
      nonEmptyTrimmed(env[MANAGED_LOCAL_DB_PASSWORD_FILE_ENV]) !== undefined;
    const hasPartialSettings =
      nonEmptyTrimmed(settings?.username) !== undefined ||
      (settings?.password !== undefined && settings.password.length > 0) ||
      nonEmptyTrimmed(settings?.passwordEnv) !== undefined ||
      nonEmptyTrimmed(settings?.passwordFile) !== undefined;
    if (hasPartialCli || hasPartialEnv || hasPartialSettings) {
      throw new Error(
        `Managed local MySQL credentials were provided without a database URL. Set --managed-db-url, ${MANAGED_LOCAL_DB_URL_ENV}, or managed.database.url.`,
      );
    }
    return { engine: 'h2' };
  }

  const { url, displayTarget } = validateAndFormatMySqlJdbcUrl(rawUrl);

  const username =
    nonEmptyTrimmed(cli.databaseUsername) ??
    nonEmptyTrimmed(env[MANAGED_LOCAL_DB_USERNAME_ENV]) ??
    nonEmptyTrimmed(settings?.username);
  if (!username) {
    throw new Error(
      `Managed local MySQL requires a username. Set --managed-db-username, ${MANAGED_LOCAL_DB_USERNAME_ENV}, or managed.database.username.`,
    );
  }

  let configuredPasswordEnvName: string | undefined;
  if (settings?.passwordEnv !== undefined) {
    const trimmed = settings.passwordEnv.trim();
    if (!trimmed || !ENV_NAME_PATTERN.test(trimmed)) {
      throw new Error(
        `Setting "managed.database.passwordEnv" must be a valid environment variable name, got "${settings.passwordEnv}".`,
      );
    }
    configuredPasswordEnvName = trimmed;
  }

  let password = '';
  let passwordSourceConfigured = false;
  if (cli.databasePassword !== undefined) {
    password = cli.databasePassword;
    passwordSourceConfigured = true;
  } else if (cli.databasePasswordFile !== undefined) {
    password = await readManagedLocalPasswordFile(cli.databasePasswordFile, {
      homeDir,
      platform,
      cwd,
    });
    passwordSourceConfigured = true;
  } else {
    const envPassword = env[MANAGED_LOCAL_DB_PASSWORD_ENV];
    const envPasswordFile = nonEmptyTrimmed(
      env[MANAGED_LOCAL_DB_PASSWORD_FILE_ENV],
    );
    if (
      envPassword !== undefined &&
      envPassword.length > 0 &&
      envPasswordFile !== undefined
    ) {
      throw new Error(
        `${MANAGED_LOCAL_DB_PASSWORD_ENV} and ${MANAGED_LOCAL_DB_PASSWORD_FILE_ENV} cannot be used together.`,
      );
    }
    if (envPasswordFile !== undefined) {
      password = await readManagedLocalPasswordFile(envPasswordFile, {
        homeDir,
        platform,
        cwd,
      });
      passwordSourceConfigured = true;
    } else if (envPassword !== undefined) {
      password = envPassword;
      passwordSourceConfigured = true;
    } else if (settings) {
      const hasSettingsPassword = settings.password !== undefined;
      const hasSettingsPasswordEnv = settings.passwordEnv !== undefined;
      const hasSettingsPasswordFile = settings.passwordFile !== undefined;
      const configuredCount =
        Number(hasSettingsPassword) +
        Number(hasSettingsPasswordEnv) +
        Number(hasSettingsPasswordFile);
      if (configuredCount > 1) {
        throw new Error(
          'managed.database.password, managed.database.passwordEnv, and managed.database.passwordFile are mutually exclusive.',
        );
      }
      if (hasSettingsPassword) {
        password = settings.password!;
        passwordSourceConfigured = true;
      } else if (hasSettingsPasswordEnv) {
        const resolved = env[configuredPasswordEnvName!];
        if (resolved === undefined) {
          throw new Error(
            `Managed local MySQL password environment variable "${configuredPasswordEnvName}" (configured via managed.database.passwordEnv) is not set.`,
          );
        }
        password = resolved;
        passwordSourceConfigured = true;
      } else if (hasSettingsPasswordFile) {
        const settingsPasswordFile = settings.passwordFile!.trim();
        if (!settingsPasswordFile) {
          throw new Error(
            'Setting "managed.database.passwordFile" must not be empty.',
          );
        }
        password = await readManagedLocalPasswordFile(settingsPasswordFile, {
          homeDir,
          platform,
          cwd,
        });
        passwordSourceConfigured = true;
      }
    }
  }

  if (password.includes('\0')) {
    throw new Error(
      'Managed local MySQL password must not contain NUL bytes; check the configured password value, password file encoding, or settings.',
    );
  }

  return {
    engine: 'mysql',
    url,
    username,
    password,
    displayTarget,
    passwordSourceConfigured,
    ...(configuredPasswordEnvName
      ? { passwordEnvName: configuredPasswordEnvName }
      : {}),
  };
}
