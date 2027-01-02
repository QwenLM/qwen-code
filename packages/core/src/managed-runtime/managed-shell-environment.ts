/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { isInternalSecretEnvVar } from '../utils/sanitize-child-env.js';
import { isUntrustedSubprocessEnvKey } from '../utils/untrusted-env-keys.js';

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
  'OPENSSL_',
  'PIP_',
  'CURL_',
  'XDG_',
  'LUA_',
  'NODE_GYP_',
  'DOTNET_',
  'CORECLR_',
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
  'FPATH',
  'HISTFILE',
  'INPUTRC',
  'SANDBOX',
  'SANDBOX_ENFORCEMENT',
  'TRACEPARENT',
  'TRACESTATE',
  'CLAUDE_PLUGIN_ROOT',
  'EXTENSIONPATH',
  // Not an ordinary property: assigning it would lose the value.
  '__PROTO__',
  // Exec redirects: pagers, editors, browser, askpass, preprocessors.
  'PAGER',
  'MANPAGER',
  'EDITOR',
  'VISUAL',
  'BROWSER',
  'FCEDIT',
  'SUDO_EDITOR',
  'SSH_ASKPASS',
  'SUDO_ASKPASS',
  'LESSOPEN',
  'LESSCLOSE',
  'VIMINIT',
  'EXINIT',
  'GVIMINIT',
  // TLS trust anchors and client/tool configuration redirects.
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_USE_SYSTEM_CA',
  'DENO_CERT',
  'DENO_TLS_CA_STORE',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'SSLKEYLOGFILE',
  'SSL_KEYLOG_FILE',
  'REQUESTS_CA_BUNDLE',
  'AWS_CA_BUNDLE',
  'BOTO_CA_BUNDLE',
  'CARGO_HTTP_CAINFO',
  'CARGO_HTTP_CHECK_REVOKE',
  'CONDA_SSL_VERIFY',
  'HEX_CACERTS_PATH',
  'GRPC_DEFAULT_SSL_ROOTS_FILE_PATH',
  'CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE',
  'WGETRC',
  'NETRC',
  'GNUPGHOME',
  'UV_CONFIG_FILE',
  'UV_NATIVE_TLS',
  'UV_INSECURE_HOST',
  'UV_INDEX_URL',
  'UV_EXTRA_INDEX_URL',
  'UV_DEFAULT_INDEX',
  'UV_PYTHON',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'CONDARC',
  'KUBECONFIG',
  'DOCKER_CONFIG',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS_VERIFY',
  'DOCKER_HOST',
  'SSH_AUTH_SOCK',
  // Load code into a program, select an interpreter, or inject build options.
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_REPL_EXTERNAL_MODULE',
  'ELECTRON_RUN_AS_NODE',
  'BUN_OPTIONS',
  'GCONV_PATH',
  'GLIBC_TUNABLES',
  'LOCPATH',
  'HOSTALIASES',
  'RES_OPTIONS',
  'NLSPATH',
  'LIBPATH',
  'SHLIB_PATH',
  'MAKEFLAGS',
  'GNUMAKEFLAGS',
  'MFLAGS',
  'CMAKE_TOOLCHAIN_FILE',
  'PKG_CONFIG',
  'PKG_CONFIG_PATH',
  'AWKPATH',
  'GAWKPATH',
  'PYTHON',
  'PYTHON3',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONSTARTUP',
  'PYTHONUSERBASE',
  'PYTHONEXECUTABLE',
  'PYTHONBREAKPOINT',
  'PYTHONINSPECT',
  'PYTHONPLATLIBDIR',
  'PYTHONDONTWRITEBYTECODE',
  'CLASSPATH',
  'JAVA_TOOL_OPTIONS',
  'JDK_JAVA_OPTIONS',
  '_JAVA_OPTIONS',
  'JAVA_OPTS',
  'JVM_OPTS',
  'JAVA_HOME',
  'MAVEN_OPTS',
  'MAVEN_ARGS',
  'GRADLE_OPTS',
  'GRADLE_USER_HOME',
  'ANT_OPTS',
  'SBT_OPTS',
  'GROOVY_OPTS',
  'JRUBY_OPTS',
  'PERL5LIB',
  'PERLLIB',
  'PERL5OPT',
  'PERLOPT',
  'PERL5DB',
  'PERL_MB_OPT',
  'PERL_MM_OPT',
  'RUBYLIB',
  'RUBYOPT',
  'RUBYPATH',
  'GEM_HOME',
  'GEM_PATH',
  'BUNDLE_GEMFILE',
  'BUNDLE_APP_CONFIG',
  'GOENV',
  'GOFLAGS',
  'GOROOT',
  'GOPATH',
  'GOBIN',
  'GOMODCACHE',
  'GOPROXY',
  'GONOSUMDB',
  'GOSUMDB',
  'RUSTC',
  'RUSTC_WRAPPER',
  'RUSTC_WORKSPACE_WRAPPER',
  'RUSTFLAGS',
  'CARGO_BUILD_RUSTC',
  'CARGO_BUILD_RUSTC_WRAPPER',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'RUSTUP_TOOLCHAIN',
  'COR_PROFILER',
  'COR_PROFILER_PATH',
  'COR_ENABLE_PROFILING',
  'PHPRC',
  'PHP_INI_SCAN_DIR',
  'R_PROFILE',
  'R_PROFILE_USER',
  'R_ENVIRON',
  'R_ENVIRON_USER',
  'R_LIBS',
  'R_LIBS_USER',
  'R_LIBS_SITE',
  'TCLLIBPATH',
]);

const REFUSED_SUFFIX =
  /(?:^|_)(?:API_KEY|ACCESS_KEY|ACCESS_KEY_ID|SECRET_KEY|PRIVATE_KEY|SIGNING_KEY|ENCRYPTION_KEY|MASTER_KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|CREDENTIALS|BEARER|CA_BUNDLE|CA_CERTS|ASKPASS)$/;

export function isManagedShellEnvironmentKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    key.length <= MANAGED_SHELL_ENVIRONMENT_LIMITS.maxKeyLength &&
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) &&
    !isUntrustedSubprocessEnvKey(key) &&
    !isInternalSecretEnvVar(key) &&
    !RESERVED_KEYS.has(upper) &&
    !RESERVED_PREFIXES.some((prefix) => upper.startsWith(prefix)) &&
    !REFUSED_SUFFIX.test(upper)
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
