/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared security policy for untrusted subprocess environment variable names.
 *
 * Lives in `@qwen-code/qwen-code-core` so both `@qwen-code/settings`
 * (`shared-env-keys.ts`) and Managed Shell environment validation
 * (`managed-shell-environment.ts`) compose one policy rather than drifting
 * across separate denylists.
 */

// Loader-affecting variables inherited from the launching shell. A daemon or
// ACP child needs them only for its own boot (e.g. the dev harness tsx
// loader); left in process.env they propagate into session subprocesses whose
// cwd is another workspace and hijack module resolution there.
//
// Scope is deliberate: code-injection vectors only — variables that make a
// spawned interpreter or OS loader execute an attacker-chosen file.
// LD_LIBRARY_PATH/DYLD_LIBRARY_PATH (library *search* paths) and ENV
// (sourced only by interactive sh, while the shell tool spawns
// non-interactive `bash -c`) stay out of this scrubbed list and remain in
// RELOAD_EXCLUDED_KEYS and Managed Shell's broader reserved set.
export const INHERITED_LOADER_ENV_KEYS = [
  'NODE_OPTIONS',
  'BUN_OPTIONS',
  // npm maps its `node-options` config onto npm_config_node_options in the
  // environment, and `npm run` lifecycle scripts apply it like NODE_OPTIONS —
  // the same hijack through an adjacent key. The config-file keys are the
  // same hijack one level up: they point npm at an attacker-chosen .npmrc
  // that can itself set node-options/script-shell/ignore-scripts, and `npm
  // run` itself exports them into the script environment.
  'npm_config_node_options',
  'npm_config_userconfig',
  'npm_config_globalconfig',
  'npm_config_script_shell',
  'npm_config_prefix',
  'NODE_PATH',
  // OPENSSL_CONF points Node's startup crypto init at an attacker `.cnf`
  // whose `nodejs_conf` section can dlopen an arbitrary engine/provider `.so`
  // before any user code runs — a pure code-injection vector with no benign
  // cross-workspace inheritance, so it is scrubbed like NODE_OPTIONS.
  'OPENSSL_CONF',
  // NODE_REPL_EXTERNAL_MODULE makes a spawned `node` REPL require() an
  // attacker file at startup. npm_config_node_gyp overrides the node-gyp
  // *script* npm's shim runs verbatim (`"$npm_config_node_gyp" "$@"`), and
  // npm_config_init_module is require()d by `npm init` (even `-y`).
  'NODE_REPL_EXTERNAL_MODULE',
  'npm_config_node_gyp',
  'npm_config_init_module',
  'LD_PRELOAD',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'BASH_ENV',
  // zsh sources $ZDOTDIR/.zshenv on every invocation, including
  // non-interactive `zsh -c` — the zsh analogue of BASH_ENV.
  'ZDOTDIR',
  // BASH_FUNC_* exported-function definitions are bash's other env-driven
  // code-import channel (non-interactive `bash -c` still imports them);
  // matched by prefix in isLoaderEnvKey, not listed here.
] as const;

// Subprocess TLS-trust, config-file-redirect, git-exec, temp-dir,
// exec-redirect, and interpreter-selection variables that untrusted sources
// (repository `.env` / `settings.env` and host-supplied Managed Shell
// environments) must never control.
export const UNTRUSTED_SUBPROCESS_ENV_KEYS = [
  // TLS verification disable & trust-anchor overrides.
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'CURL_CA_BUNDLE',
  'REQUESTS_CA_BUNDLE',
  'GIT_SSL_CAINFO',
  'GIT_SSL_CAPATH',
  'npm_config_cafile',
  'npm_config_ca',
  'npm_config_strict_ssl',
  'npm_config_strict-ssl',
  'PIP_CERT',
  // Client/package-manager/XDG config-file redirects.
  'CURL_HOME',
  'WGETRC',
  'PIP_CONFIG_FILE',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  // Git command-execution and config-injection variables.
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'GIT_ASKPASS',
  'GIT_PROXY_COMMAND',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  'GIT_EXTERNAL_DIFF',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  // Temporary directory redirects.
  'TMPDIR',
  'TMP',
  'TEMP',
  // Askpass, pager preprocessor, editor, git-binary, and browser exec redirects.
  'SSH_ASKPASS',
  'LESSOPEN',
  'LESSCLOSE',
  'VISUAL',
  'EDITOR',
  'npm_config_git',
  'BROWSER',
  // Interpreter selection and startup-file redirects.
  'NODE_GYP_FORCE_PYTHON',
  'npm_config_python',
  'PYTHON',
  'PYTHONSTARTUP',
] as const;

// Numbered GIT_CONFIG_KEY_<n> / GIT_CONFIG_VALUE_<n> pairs read by git up to
// GIT_CONFIG_COUNT.
export const UNTRUSTED_SUBPROCESS_ENV_KEY_PATTERNS = [
  /^git_config_key_\d+$/u,
  /^git_config_value_\d+$/u,
] as const;

const canonicalLoaderKey = (key: string): string =>
  key.toLowerCase().replace(/_/gu, '-');

const LOADER_ENV_KEYS: ReadonlySet<string> = new Set(
  INHERITED_LOADER_ENV_KEYS.map(canonicalLoaderKey),
);

const UNTRUSTED_SUBPROCESS_ENV_KEY_SET: ReadonlySet<string> = new Set(
  UNTRUSTED_SUBPROCESS_ENV_KEYS.map((key) => key.toLowerCase()),
);

// Loader-key matching is case-insensitive and treats npm config-key
// underscore/hyphen spellings as equivalent.
export function isLoaderEnvKey(key: string): boolean {
  const canonical = canonicalLoaderKey(key);
  return canonical.startsWith('bash-func-') || LOADER_ENV_KEYS.has(canonical);
}

/**
 * Whether `key` names NODE_OPTIONS, in any spelling that `isLoaderEnvKey`
 * accepts.
 */
export function isNodeOptionsEnvKey(key: string): boolean {
  return canonicalLoaderKey(key) === 'node-options';
}

/**
 * Whether `key` is a loader, TLS-trust, config-redirect, git-exec, temp-dir,
 * exec-redirect, or interpreter-selection variable that untrusted callers must
 * never set.
 */
export function isUntrustedSubprocessEnvKey(key: string): boolean {
  if (isLoaderEnvKey(key)) return true;
  const lower = key.toLowerCase();
  return (
    UNTRUSTED_SUBPROCESS_ENV_KEY_SET.has(lower) ||
    UNTRUSTED_SUBPROCESS_ENV_KEY_PATTERNS.some((pattern) => pattern.test(lower))
  );
}
