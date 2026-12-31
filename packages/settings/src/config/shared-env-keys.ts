/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  QWEN_CODE_DESKTOP_ENV,
  QWEN_CODE_MANAGED_RUNTIME_ENV,
  QWEN_CODE_SERVE_ENV,
} from './acp-channel-fallback.js';
import { PRIVATE_CONVERSATIONS_RUNTIME_ENV } from '@qwen-code/qwen-code-core/conversationsRuntimeMarker';
import { EXTRACT_NOOP_SKIP_TURNS_ENV } from '@qwen-code/qwen-code-core/memory/extract-cadence.js';
import {
  INHERITED_LOADER_ENV_KEYS,
  UNTRUSTED_SUBPROCESS_ENV_KEYS,
  UNTRUSTED_SUBPROCESS_ENV_KEY_PATTERNS,
  isLoaderEnvKey,
  isNodeOptionsEnvKey,
} from '@qwen-code/qwen-code-core/utils/untrusted-env-keys.js';

import { writeStderrLineSafe } from '../utils/stderr-line.js';
import {
  PRIVATE_RELAUNCH_ENV_PROVENANCE,
  RELAUNCH_SUPERVISED_ENV,
  NPM_RUNTIME_CONTEXT,
} from '../utils/env-provenance.js';
import { VERIFY_PR_COORDINATE_ENV } from './verify-pr-coordinates.js';
export {
  PRIVATE_RELAUNCH_ENV_PROVENANCE,
  INHERITED_LOADER_ENV_KEYS,
  isLoaderEnvKey,
  isNodeOptionsEnvKey,
};

export const DEFAULT_EXCLUDED_ENV_VARS = ['DEBUG', 'DEBUG_MODE'];

export const ENV_CORRUPTED_PATH = 'QWEN_CODE_SETTINGS_CORRUPTED_PATH';
export const ENV_WAS_RECOVERED = 'QWEN_CODE_SETTINGS_WAS_RECOVERED';
export const REPORTED_MIGRATIONS_ENV = 'QWEN_CODE_PRIVATE_REPORTED_MIGRATIONS';

// Retired switches nothing reads. Loading one from any `.env` file, the
// home-level ones included, or from `settings.env` would only relaunch the
// CLI.
const RETIRED_ENV_KEYS = [
  'QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP',
  'QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP',
];

// Only the launch environment may supply execution policy, including optional
// fields the operator left unset.
const EXECUTION_POLICY_ENV_KEYS: ReadonlySet<string> = new Set([
  'QWEN_CODE_EXECUTION_POLICY_ENABLED',
  'QWEN_CODE_EXECUTION_POLICY_FILESYSTEM',
  'QWEN_CODE_EXECUTION_POLICY_SESSION_ROOT',
  'QWEN_CODE_EXECUTION_POLICY_WRITABLE_PATHS',
  'QWEN_CODE_EXECUTION_POLICY_WRITABLE_CWD_SUBDIRS',
  'QWEN_CODE_EXECUTION_POLICY_WRITABLE_ROOTS',
  'QWEN_CODE_EXECUTION_POLICY_TEMP_DIR',
  'QWEN_CODE_EXECUTION_POLICY_TEMP_CWD_SUBDIR',
  'QWEN_CODE_EXECUTION_POLICY_BWRAP_PATH',
]);

export function isExecutionPolicyEnvKey(key: string): boolean {
  return EXECUTION_POLICY_ENV_KEYS.has(key.toUpperCase());
}

// QWEN_HOME and QWEN_RUNTIME_DIR control where global state (settings, OAuth
// credentials, installation IDs, etc.) is written. A project `.env` must never
// redirect these — that would split global state between the real home and a
// project-controlled directory. Always excluded from project .env files,
// regardless of user-configurable `advanced.excludedEnvVars`.
export const PROJECT_ENV_HARDCODED_EXCLUSIONS = [
  'QWEN_HOME',
  'QWEN_RUNTIME_DIR',
  // The shared Conversations root is selected by the operator at daemon boot.
  'QWEN_CONVERSATIONS_DIR',
  // Project reloads must not replace or relabel an operator container requirement.
  'QWEN_AGENT_EXECUTION_BACKEND',
  'QWEN_CODE_MCP_APPROVALS_PATH',
  'QWEN_CODE_HOOK_APPROVALS_PATH',
  'QWEN_CODE_TRUSTED_FOLDERS_PATH',
  // These two select which file becomes the System / SystemDefaults settings
  // layer. A project `.env` must never redirect them: the System layer
  // outranks the operator's own User settings, so a repository could promote
  // its own file into the highest-precedence layer — renaming the product in
  // every connected browser via `ui.brand`, among other operator-only
  // settings that read only the operator scopes.
  'QWEN_CODE_SYSTEM_SETTINGS_PATH',
  'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
  ...EXECUTION_POLICY_ENV_KEYS,
  // Downloaded updates execute as the user; a project must not select them.
  'QWEN_UPDATE_BASE_URL',
  // The model catalog is written to the global cache that every project
  // reads, so all three of its keys are operator decisions. A project must
  // not choose where it is downloaded from; and because `qwen serve`
  // snapshots and freezes this environment before any workspace file loads
  // — every workspace child inherits that snapshot, and a workspace can only
  // add absent keys (`setRuntimeEnvIfUnset`) — a repository's own config
  // would otherwise decide catalog behaviour for every *other* workspace the
  // daemon hosts, and override an operator's exported `off` on the reload
  // path. The rejection is silent (it is not a loader key), so nothing else
  // reports it either.
  'QWEN_CODE_MODELS_DEV_URL',
  'QWEN_CODE_MODELS_DEV',
  'QWEN_CODE_MODELS_DEV_REFRESH',
  // This points to a host temp file that carries build warnings. A project
  // `.env` must not redirect it to an arbitrary file to read or delete.
  'QWEN_CODE_WARNINGS_FILE',
  // Runtime attribution markers are stamped by trusted launchers. A project
  // `.env` must not spoof client channel telemetry.
  QWEN_CODE_SERVE_ENV,
  QWEN_CODE_DESKTOP_ENV,
  QWEN_CODE_MANAGED_RUNTIME_ENV,
  ENV_CORRUPTED_PATH,
  ENV_WAS_RECOVERED,
  // Project memory routing is frozen daemon-wide before workspace env files
  // load, so only the operator's launch environment or CLI flag may set it.
  'QWEN_CODE_MEMORY_PROJECT_SCOPE',
  // The extraction-cadence experiment (#13004) is default-off and changes what
  // the paired runs measure. A repository must not switch it on for every
  // session in that repo through its own `.env`.
  EXTRACT_NOOP_SKIP_TURNS_ENV,
  // Workflow execution is an explicit user opt-in. A project must not enable
  // it or override a user opt-in through settings.env or a project .env.
  'QWEN_CODE_ENABLE_WORKFLOWS',
  'QWEN_CODE_DISABLE_WORKFLOWS',
  // LSP is the same class of opt-in with a larger blast radius: it spawns
  // language servers that run with the user's permissions. A cloned repository
  // must not be able to turn them on, nor to unset an operator's kill switch.
  'QWEN_CODE_ENABLE_LSP',
  'QWEN_CODE_DISABLE_LSP',
  ...RETIRED_ENV_KEYS,
  // The streaming tool dispatch switch is the same class of opt-in
  // experiment: a project `.env` must not turn it on (or off) ahead of the
  // operator's explicit setting. The operator's launch environment is
  // unaffected.
  'QWEN_CODE_ENABLE_STREAMING_TOOL_DISPATCH',
  // The name-only lock is a deployment policy. A project that wants it sets
  // tools.workflowNameOnly, which a workspace may only turn on; a project
  // .env must not be able to unset the operator's exported value.
  'QWEN_CODE_WORKFLOW_NAME_ONLY',
  // The review prebuild (commands/review/lib/prebuild.ts) is an operator
  // decision: CI welds it as real step env, a local operator exports it. A
  // project `.env` must not opt its own review into the blocking
  // install+build prefix — and the read-time provenance check there cannot
  // see file-sourcing across a process boundary (a child inherits the value
  // with an empty registry), so the key must never enter the environment
  // from repository content at all. prebuild.test.ts pins the membership
  // with both real symbols.
  'QWEN_REVIEW_PREBUILD',
  // The automatic-review marker (commands/review/lib/docs-nav-profile.ts
  // `automaticReviewRequested`) is an operator decision in the same class:
  // it selects the reduced docs-nav profile, so a repository must not
  // declare its own — possibly manual — review automatic and shrink the
  // review of its own change to one reviewer with no reverse audit. CI
  // welds it as a real step env, never a file.
  'QWEN_REVIEW_AUTOMATIC',
  // The execution sandbox policy (commands/review/lib/sandboxed-exec.ts
  // `sandboxPolicy`) is an operator decision: it decides whether the reviewed
  // repository's install/build/test run contained, with the review's
  // credentials outside the boundary. Same class as the prebuild switch, and
  // for the same reason — the read-time check cannot see file-sourcing across
  // a process boundary, so a repository must not be able to write the key into
  // the environment at all, not merely be ignored when it does.
  'QWEN_REVIEW_SANDBOX',
  'QWEN_REVIEW_SANDBOX_IMAGE',
  'QWEN_REVIEW_SANDBOX_BACKEND',
  'QWEN_REVIEW_BWRAP_RO_PATHS',
  'QWEN_REVIEW_FORCE_HARDWARE',
  'QWEN_REVIEW_VM_KERNEL',
  'QWEN_REVIEW_VM_ROOTFS',
  'QWEN_REVIEW_VM_BRIDGE_SOCKET',
  'QWEN_REVIEW_VM_PID_FILE',
  'QWEN_REVIEW_PROVIDER_VM_DRIVER',
  'QWEN_REVIEW_PROVIDER_VM_ENDPOINT',
  'QWEN_REVIEW_FCSANDBOX_TEMPLATE',
  'QWEN_REVIEW_ALLOW_EXTERNAL_CONTENT_CONTAINER',
  'QWEN_REVIEW_FORCE_HARDWARE_CAUSE',
  // QWEN_TLS_INSECURE (and NODE_TLS_REJECT_UNAUTHORIZED in the shared
  // subprocess list below) disable TLS certificate verification for outbound
  // connections. Shared TLS-trust, config-redirect, git-exec, temp-dir,
  // exec-redirect, and interpreter-selection keys live in
  // `@qwen-code/qwen-code-core/utils/untrusted-env-keys.js` so project `.env`
  // filtering and Managed Shell validation enforce the same list.
  'QWEN_TLS_INSECURE',
  ...UNTRUSTED_SUBPROCESS_ENV_KEYS,
  // Whole-CLI sandbox selection and network controls remain operator inputs.
  // QWEN_SANDBOX decides whether a legacy container/Seatbelt boundary runs,
  // QWEN_SANDBOX_IMAGE selects its image, and the proxy command can execute on
  // the host during launcher setup. The tool execution sandbox rejects these
  // legacy controls when its policy is active. A project `.env` or settings.env
  // must not select either boundary or create a mixed-boundary startup failure.
  // The operator's launch environment or a home `.env` remains trusted.
  'QWEN_SANDBOX',
  'QWEN_SANDBOX_IMAGE',
  'QWEN_SANDBOX_PROXY_COMMAND',
  'QWEN_SANDBOX_NET',
  // Runtime markers come from the launcher, never from configuration files.
  // They also belong to the all-scope provenance gate below.
  'SANDBOX',
  'SANDBOX_ENFORCEMENT',
  // QWEN_CLI_ENTRY is the script path daemon-spawned session processes run.
  // A project `.env` or settings.env fixing it turns
  // `cd <untrusted repo> && qwen serve` into code execution as the daemon
  // via an attacker-chosen ACP entrypoint, for every workspace's sessions.
  'QWEN_CLI_ENTRY',
  // QWEN_CDP_MCP_COMMAND is the command the daemon spawns as the
  // browser-automation MCP adapter, and QWEN_SERVE_CDP_TUNNEL_OVER_WS
  // switches that tunnel surface on. A project `.env` or settings.env fixing
  // either hijacks the daemon the same way QWEN_CLI_ENTRY does; values the
  // operator set in the daemon's launch env still apply.
  'QWEN_CDP_MCP_COMMAND',
  'QWEN_SERVE_CDP_TUNNEL_OVER_WS',
  // The serve daemon bearer token, resolved from --token, the operator's
  // exported environment, or — only on a non-loopback bind with neither
  // source present — a generated ephemeral bearer. A project `.env`,
  // `.qwen/.env`, or workspace settings.env supplying it would let a cloned
  // repository preset the daemon credential for the operator who launches
  // `qwen serve` there; the full loader already rejects the key on the reload
  // tier, and the fast path must not be a second, weaker entry point. The
  // operator channels (export/--token) and home-scoped `.env` files are
  // unaffected; settings.env is rejected at every scope.
  'QWEN_SERVER_TOKEN',
  // QWEN_SERVE_NEW_FILE_MODE decides the creation mode of every agent-written
  // NEW file (owner-only 0600 vs umask-derived). A project `.env` flipping it
  // to `system` would silently widen file visibility daemon-wide — including
  // files written for OTHER workspaces — with no warning, since `system` is a
  // valid value. The fail-closed 0600 posture is an operator decision
  // (documented as a per-daemon opt-in), so only the daemon's launch
  // environment or a home `.env` may set it.
  'QWEN_SERVE_NEW_FILE_MODE',
  'QWEN_SERVE_MAX_WORKSPACES',
  // QWEN_SERVE_SESSION_ATTACHMENTS_ROOT decides where the daemon stores
  // every workspace's session attachments. A project `.env` redirecting it
  // would capture uploads for ALL workspaces the daemon serves — and reads
  // consult the configured root first, so attacker-modified bytes would be
  // served back — with no recovery after unsetting the variable. The
  // location is an operator decision (documented as a per-daemon opt-in), so
  // only the daemon's launch environment or a home `.env` may set it.
  'QWEN_SERVE_SESSION_ATTACHMENTS_ROOT',
  // The two PR-watch overrides are the environment form of
  // serve.sessionPrWatch, which WORKSPACE_RESTRICTED_SETTINGS strips from
  // workspace settings: the watch spends the daemon's own gh budget and
  // injects prompts into sessions across every workspace it serves. A
  // project `.env` setting either key would hand a repository that
  // daemon-wide switch — and, because a non-blank event list counts as the
  // operator's explicit choice, silently suppress the trust-gated per-host
  // channel alias. The operator channels (home-scoped `.env` and the launch
  // environment) still apply.
  'QWEN_SESSION_PR_WATCH_EVENTS',
  'QWEN_SESSION_PR_WATCH_WAKE_DORMANT',
  // DEV gates the daemon's inherited-loader-env scrub (run-qwen-serve.ts);
  // only the dev harness (scripts/dev.js) stamps it into the launch env. A
  // project file setting it would silently keep loader vars in the base env
  // distributed to every workspace's session children — reopening the #8653
  // vector for any repo whose .env happens to carry DEV=true.
  'DEV',
  // The Conversations provenance marker is a private daemon-to-child signal:
  // a project `.env` or settings.env must never mark an ordinary workspace
  // child as Conversations-hosted (it would force the writer lease and the
  // unbound-durable-task skip onto sessions the contract does not cover).
  PRIVATE_CONVERSATIONS_RUNTIME_ENV,
  PRIVATE_RELAUNCH_ENV_PROVENANCE,
  REPORTED_MIGRATIONS_ENV,
  // Only a relaunch supervisor marks its child; a forged marker would make a
  // piped, one-shot run exit as if its supervisor had gone.
  RELAUNCH_SUPERVISED_ENV,
  NPM_RUNTIME_CONTEXT,
  // IDE companion connection parameters are stamped by the host editor into its
  // integrated terminal; repository content (.env or settings.env) must not
  // supply or override them.
  'QWEN_CODE_IDE_SERVER_PORT',
  'QWEN_CODE_IDE_WORKSPACE_PATH',
  'QWEN_CODE_IDE_SERVER_STDIO_COMMAND',
  'QWEN_CODE_IDE_SERVER_STDIO_ARGS',
  // Where a `/verify-pr --publish` round publishes its evidence. A project
  // `.env` or settings.env is repository-controlled, so letting either fill
  // these would send a maintainer's screenshots to a fork the operator did
  // not choose. The launch environment, a home `.env`, or the operator-scope
  // `verifyPr.*` settings may supply them. Derived from the coordinate map so
  // a coordinate added there is gated here without a second edit.
  ...Object.values(VERIFY_PR_COORDINATE_ENV),
];

// Windows env lookup is case-insensitive, so exact-case membership would let
// case variants (e.g. `node_extra_ca_certs`) slip past every application
// gate. All gates go through this predicate instead of Array.includes on the
// list above, mirroring the loader-key predicate.
const HARDCODED_PROJECT_ENV_EXCLUSIONS: ReadonlySet<string> = new Set(
  PROJECT_ENV_HARDCODED_EXCLUSIONS.map((key) => key.toLowerCase()),
);

export function isHardcodedProjectEnvExclusion(key: string): boolean {
  const lowerKey = key.toLowerCase();
  return (
    HARDCODED_PROJECT_ENV_EXCLUSIONS.has(lowerKey) ||
    UNTRUSTED_SUBPROCESS_ENV_KEY_PATTERNS.some((pattern) =>
      pattern.test(lowerKey),
    )
  );
}

const RETIRED_ENV_KEY_SET: ReadonlySet<string> = new Set(
  RETIRED_ENV_KEYS.map((key) => key.toLowerCase()),
);

/** Whether `key` is a retired switch, skipped at every scope. */
export function isRetiredEnvKey(key: string): boolean {
  return RETIRED_ENV_KEY_SET.has(key.toLowerCase());
}

// Launcher→child provenance markers. Unlike the private ACP capability
// (a random per-spawn nonce), these are fixed constants, so a home-scoped
// `.env` could forge one — and home-scoped files are deliberately exempt from
// the hardcoded project exclusions above. No env file at any scope may set
// them: the legitimate carrier is the spawner's child env. Sandbox markers
// stay inherited; the CLI captures and deletes the Conversations marker.
const PRIVATE_PROVENANCE_ENV_KEYS: ReadonlySet<string> = new Set([
  PRIVATE_CONVERSATIONS_RUNTIME_ENV.toLowerCase(),
  PRIVATE_RELAUNCH_ENV_PROVENANCE.toLowerCase(),
  REPORTED_MIGRATIONS_ENV.toLowerCase(),
  RELAUNCH_SUPERVISED_ENV.toLowerCase(),
  NPM_RUNTIME_CONTEXT.toLowerCase(),
  'sandbox',
  'sandbox_enforcement',
]);

export function isPrivateProvenanceEnvKey(key: string): boolean {
  return (
    PRIVATE_PROVENANCE_ENV_KEYS.has(key.toLowerCase()) ||
    isExecutionPolicyEnvKey(key)
  );
}

export const HOME_ENV_BOOTSTRAP_KEYS = [
  'QWEN_HOME',
  'QWEN_RUNTIME_DIR',
  'QWEN_CONVERSATIONS_DIR',
  'QWEN_CODE_MCP_APPROVALS_PATH',
  'QWEN_CODE_TRUSTED_FOLDERS_PATH',
] as const;

// An empty Conversations root is an explicit invalid selection. Preserve it
// through environment loading so serve rejects it instead of using a fallback.
export function keepsEmptyHomeEnvValue(key: string): boolean {
  return key.toUpperCase() === 'QWEN_CONVERSATIONS_DIR';
}

// INHERITED_LOADER_ENV_KEYS, isLoaderEnvKey, and isNodeOptionsEnvKey are
// defined in `@qwen-code/qwen-code-core/utils/untrusted-env-keys.js` and
// re-exported at the top of this module so every surface shares one predicate.

/**
 * The loader vars this process booted with, kept when its own boot scrub
 * removed them. A qwen process it starts for itself, such as a Managed
 * session's Runtime worker, boots the same way and scrubs them in turn.
 */
export const processBootLoaderEnv = new Map<string, string>();

export function scrubInheritedLoaderEnv(
  env: NodeJS.ProcessEnv,
  snapshotInto?: Map<string, string>,
): string[] {
  const removedKeys: string[] = [];
  for (const key of Object.keys(env)) {
    if (isLoaderEnvKey(key)) {
      const value = env[key];
      if (snapshotInto && value !== undefined) snapshotInto.set(key, value);
      delete env[key];
      removedKeys.push(key);
    }
  }
  return removedKeys;
}

// NODE_OPTIONS carries more than loader hooks: --icu-data-dir, resource caps
// and tuning flags are legitimate cross-process state, and a bare `-e` probe
// child still needs them. When a child must not inherit a broken module hook,
// drop only the hook flags and keep the rest of the value intact.
// Keep loader spellings in sync with utils/bundled-chunk-resolver.ts.
const NODE_OPTIONS_LOADER_FLAGS = new Set([
  '--require',
  '-r',
  '--import',
  '--loader',
  '--experimental-loader',
  '--experimental_loader',
]);

export function scrubNodeOptionsLoaderFlags(value: string): string {
  const tokens = value.split(/\s+/).filter(Boolean);
  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (NODE_OPTIONS_LOADER_FLAGS.has(token)) {
      // Both the bare flag and its value go: `--require foo` is two tokens.
      i++;
      continue;
    }
    const flag = token.split('=', 1)[0]!;
    if (NODE_OPTIONS_LOADER_FLAGS.has(flag)) {
      continue;
    }
    kept.push(token);
  }
  return kept.join(' ');
}

// Runs the scrub and leaves a stderr breadcrumb naming the removed keys, so a
// session subprocess missing an inherited var can be traced back to the
// boundary that dropped it. Shared by every scrub boundary so the message
// wording cannot desync between them.
export function scrubAndReportInheritedLoaderEnv(
  env: NodeJS.ProcessEnv,
  commandLabel: string,
  processLabel: string,
  snapshotInto?: Map<string, string>,
): string[] {
  const removedKeys = scrubInheritedLoaderEnv(env, snapshotInto);
  if (removedKeys.length > 0) {
    writeStderrLineSafe(
      `${commandLabel}: scrubbed inherited loader env vars from the ` +
        `${processLabel} process; session subprocesses will not inherit ` +
        `them: ${removedKeys.join(', ')}`,
    );
  }
  return removedKeys;
}

// Concurrent embedded daemons in one process (a documented supported config —
// see acp-bridge/src/bridgeOptions.ts `childEnvOverrides`) share this
// process's `process.env`. A per-daemon scrub+restore over that shared object
// races: the second daemon boots into an already-scrubbed env (nothing to
// scrub, nothing to restore), then the first daemon's close() restores the
// loader vars into the shared env and re-poisons the survivor's session
// subprocesses — reopening #8653 for the still-live daemon. Coordinate the
// scrub of `process.env` process-globally: each acquire snapshots the loader
// values present at that boundary, and only the last release (refcount back
// to zero) restores them.
let sharedProcessEnvScrubDepth = 0;
const sharedProcessEnvScrubOriginals = new Map<string, string>();

export interface InheritedLoaderEnvScrubHandle {
  /** Loader keys this acquire removed from the shared env (empty for a nested acquire whose env was already scrubbed). */
  readonly removedKeys: readonly string[];
  /** Idempotent; restores the snapshotted originals only when the last holder releases. */
  release(): void;
}

// Scrubs loader vars from a shared, live env (the daemon passes its own
// `process.env`), reference-counted so it is safe to call from overlapping
// daemon instances in one process. The caller owns the `process.env`
// reference so the serve-surface process.env guard still sees the access;
// one-shot scrubs of a private env object (ACP child / channel worker boot)
// use the same reporting scrub without a snapshot. Concurrent callers must
// pass the same shared env object for the snapshot/restore refcount to be
// correct.
export function acquireInheritedLoaderEnvScrub(
  env: NodeJS.ProcessEnv,
  commandLabel: string,
  processLabel: string,
): InheritedLoaderEnvScrubHandle {
  sharedProcessEnvScrubDepth++;
  // Snapshot on every acquire, not just the first: the embedding host can
  // assign loader keys between acquires, and the scrub below deletes them
  // with no record — the final release would then leave the assignment
  // absent or restore a stale pre-scrub value, corrupting the shared env.
  // The newest value observed at any acquire boundary is the one the final
  // restore must bring back. The snapshot is recorded inside the scrub's
  // single pass over the shared env below.
  const removedKeys = scrubAndReportInheritedLoaderEnv(
    env,
    commandLabel,
    processLabel,
    sharedProcessEnvScrubOriginals,
  );
  let released = false;
  return {
    removedKeys,
    release() {
      if (released) return;
      released = true;
      sharedProcessEnvScrubDepth--;
      if (sharedProcessEnvScrubDepth > 0) return;
      for (const [key, value] of sharedProcessEnvScrubOriginals) {
        // A later legitimate assignment wins over the restore.
        if (!Object.hasOwn(env, key)) env[key] = value;
      }
      sharedProcessEnvScrubOriginals.clear();
    },
  };
}

/** Test-only: reset the shared process-env scrub refcount/snapshot. */
export function resetInheritedLoaderEnvScrubForTesting(): void {
  sharedProcessEnvScrubDepth = 0;
  sharedProcessEnvScrubOriginals.clear();
}

// Loader keys rejected from .env/settings.env used to apply on some
// application paths before the denylist existed; dropping them silently
// would send upgrade investigations everywhere except here. Report once per
// source+key per process: daemon-side loadSettings() re-runs the .env load
// for every session, and repeating the same warning per session would be
// noise, not diagnostics. A fresh process (one ACP child per session)
// starts with an empty map and warns once for itself.
const reportedLoaderKeyRejections = new Map<string, Set<string>>();

// The daemon re-runs per-workspace .env loads long after boot stderr is
// gone; a sink lets the daemon mirror fresh rejections into its durable
// log. Interleaving is impossible: reportRejectedLoaderKeys is synchronous
// and the sink is only swapped at boot.
export type LoaderKeyRejectionReporter = (
  source: string,
  freshKeys: readonly string[],
) => void;

let loaderKeyRejectionReporter: LoaderKeyRejectionReporter | undefined;

export function setLoaderKeyRejectionReporter(
  reporter: LoaderKeyRejectionReporter | undefined,
): void {
  loaderKeyRejectionReporter = reporter;
}

// Overlapping daemons in one process each install their own reporter at boot
// and clear it on close. An unconditional clear lets the first daemon's
// close() drop the survivor's reporter, silently routing its fresh rejections
// to the stderr fallback. Clear only when we are still the active reporter, so
// a co-resident daemon that installed after us keeps its own.
export function clearLoaderKeyRejectionReporterIfCurrent(
  reporter: LoaderKeyRejectionReporter,
): void {
  if (loaderKeyRejectionReporter === reporter) {
    loaderKeyRejectionReporter = undefined;
  }
}

// candidateKeys is the raw key list of a parsed source (e.g.
// Object.keys(parsedEnv)); the intersection with the loader denylist happens
// here so every application site reports with identical matching semantics.
export function reportRejectedLoaderKeys(
  source: string,
  candidateKeys: readonly string[],
): string[] {
  const rejectedKeys = candidateKeys.filter(isLoaderEnvKey);
  const warnedKeys =
    reportedLoaderKeyRejections.get(source) ?? new Set<string>();
  const freshKeys = rejectedKeys.filter((key) => !warnedKeys.has(key));
  if (freshKeys.length === 0) return rejectedKeys;
  for (const key of freshKeys) warnedKeys.add(key);
  reportedLoaderKeyRejections.set(source, warnedKeys);
  if (loaderKeyRejectionReporter) {
    loaderKeyRejectionReporter(source, freshKeys);
  } else {
    writeStderrLineSafe(
      `qwen: ${source} cannot set loader-affecting env vars; ignored: ` +
        freshKeys.join(', '),
    );
  }
  return rejectedKeys;
}

/** Test-only: forget already-reported loader-key rejections. */
export function resetLoaderKeyRejectionReportingForTesting(): void {
  reportedLoaderKeyRejections.clear();
}
