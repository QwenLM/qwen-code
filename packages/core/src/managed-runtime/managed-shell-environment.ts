/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The host-supplied environment of a Managed Session's Shell children. A string
 * sets the variable, `null` removes it from the child. `ManagedShellEnvironment`
 * in packages/managed-agent-server applies the same rule; both sides replay
 * contracts/managed-shell-environment-v1.fixtures.json. See
 * docs/design/2026-12-27-managed-shell-environment.md.
 */
export type ManagedShellEnvironment = Readonly<Record<string, string | null>>;

/** The private Shell and Monitor input field that carries the environment. */
export const MANAGED_SHELL_ENVIRONMENT_FIELD = 'managedEnvironment';

export const MANAGED_SHELL_ENVIRONMENT_FEATURE = 'shell-environment/1';

/** A Worker that knows the field says so on each answer to a tool request. */
export const MANAGED_SHELL_ENVIRONMENT_HEADER =
  'X-Qwen-Managed-Shell-Environment';

export const MANAGED_SHELL_ENVIRONMENT_LIMITS = Object.freeze({
  maxKeys: 32,
  maxKeyLength: 128,
  maxValueBytes: 1024,
  maxTotalBytes: 8192,
});

const RESERVED_PREFIXES = [
  'QWEN_',
  'LD_',
  'DYLD_',
  'BASH_',
  'GIT_',
  'NPM_CONFIG_',
];

const RESERVED_KEYS = new Set([
  // Owned by the shell or the runtime.
  'PATH',
  'HOME',
  'USERPROFILE',
  'SHELL',
  'USER',
  'LOGNAME',
  'PWD',
  'OLDPWD',
  'TMPDIR',
  'TMP',
  'TEMP',
  'TERM',
  'PAGER',
  'ENV',
  'IFS',
  'CDPATH',
  'SHELLOPTS',
  'BASHOPTS',
  'PS0',
  'PS1',
  'PS2',
  'PS4',
  'PROMPT_COMMAND',
  'ZDOTDIR',
  'TRACEPARENT',
  'TRACESTATE',
  'CLAUDE_PLUGIN_ROOT',
  'EXTENSIONPATH',
  // Not an ordinary property: assigning it would lose the value.
  '__PROTO__',
  // Load code into a program that the child starts, or change what it trusts.
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_REPL_EXTERNAL_MODULE',
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'ELECTRON_RUN_AS_NODE',
  'BUN_OPTIONS',
  'OPENSSL_CONF',
  'OPENSSL_ENGINES',
  'OPENSSL_MODULES',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'SSLKEYLOGFILE',
  'CURL_CA_BUNDLE',
  'REQUESTS_CA_BUNDLE',
  'AWS_CA_BUNDLE',
  'GCONV_PATH',
  'GLIBC_TUNABLES',
  'LOCPATH',
  'LESSOPEN',
  'LESSCLOSE',
  'SSH_ASKPASS',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONSTARTUP',
  'PYTHONDONTWRITEBYTECODE',
  'PERL5LIB',
  'PERLLIB',
  'PERL5OPT',
  'RUBYLIB',
  'RUBYOPT',
  'GEM_HOME',
  'GEM_PATH',
  'LUA_INIT',
  'LUA_PATH',
  'LUA_CPATH',
  'CLASSPATH',
  'JAVA_TOOL_OPTIONS',
  'JDK_JAVA_OPTIONS',
  '_JAVA_OPTIONS',
  'DOTNET_STARTUP_HOOKS',
]);

const SECRET_SUFFIX =
  /(?:^|_)(?:API_KEY|ACCESS_KEY|ACCESS_KEY_ID|SECRET_KEY|PRIVATE_KEY|SIGNING_KEY|ENCRYPTION_KEY|MASTER_KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|CREDENTIALS|BEARER)$/;

export function isManagedShellEnvironmentKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    key.length <= MANAGED_SHELL_ENVIRONMENT_LIMITS.maxKeyLength &&
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) &&
    !RESERVED_KEYS.has(upper) &&
    !RESERVED_PREFIXES.some((prefix) => upper.startsWith(prefix)) &&
    !SECRET_SUFFIX.test(upper)
  );
}

/** Parses untrusted input. The error never contains a value. */
export function parseManagedShellEnvironment(
  value: unknown,
): ManagedShellEnvironment {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Managed Shell environment is invalid.');
  const entries = Object.entries(value);
  let total = 0;
  for (const [key, item] of entries) {
    if (!isManagedShellEnvironmentKey(key))
      throw new Error('Managed Shell environment has a refused name.');
    const bytes = typeof item === 'string' ? Buffer.byteLength(item) : 0;
    if (
      (item !== null && typeof item !== 'string') ||
      bytes > MANAGED_SHELL_ENVIRONMENT_LIMITS.maxValueBytes ||
      /[\p{Cc}\p{Surrogate}]/u.test(item ?? '')
    )
      throw new Error(`Managed Shell environment value of ${key} is invalid.`);
    // A removal adds nothing: the number and length of names bound it.
    if (item !== null) total += key.length + bytes;
  }
  if (
    entries.length > MANAGED_SHELL_ENVIRONMENT_LIMITS.maxKeys ||
    total > MANAGED_SHELL_ENVIRONMENT_LIMITS.maxTotalBytes
  )
    throw new Error('Managed Shell environment is too large.');
  return Object.freeze(Object.fromEntries(entries));
}

/** The environment of the Managed tool call in progress. */
export const managedShellEnvironmentContext =
  new AsyncLocalStorage<ManagedShellEnvironment>();

/**
 * Applies the environment of the call in progress to a child environment. A
 * cleared key is deleted rather than set to `undefined`, which a PTY would pass
 * on as text.
 */
export function withManagedShellEnvironment<
  T extends Readonly<Record<string, string | undefined>>,
>(inherited: T): T {
  const managed = managedShellEnvironmentContext.getStore();
  if (!managed) return inherited;
  const env: Record<string, string | undefined> = { ...inherited };
  for (const [key, value] of Object.entries(managed)) {
    if (value === null) delete env[key];
    else env[key] = value;
  }
  return env as T;
}
