/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Running the reviewed PR's own code behind a container boundary (#9556).
 *
 * A review executes the code it is reviewing. `build-test` runs the commands
 * the reviewed repository's `package.json` names — `npm ci` with its
 * `preinstall`/`postinstall` scripts, the build, the suite — and
 * `test-efficacy` runs that suite again once per baseline, control, mutant,
 * hunk probe and revert. Both did it as the invoking identity, in that
 * identity's environment: measured at the two call sites, the PR's code was
 * handed `process.env` entire, which on CI carries `OPENAI_API_KEY` and
 * `GH_TOKEN`. Reading them is one line in a `postinstall`, and it needs none
 * of the git-config machinery the review pipeline's threat findings are built
 * on.
 *
 * So the boundary goes around the EXECUTIONS, not around the review agent.
 * Wrapping the agent was tried first and is the wrong shape: its secrets do
 * not survive the container's env allowlist, its `timeout` reaps the host-side
 * client rather than the container, its CLI version stops matching the
 * runner's — and after all of it the mount is the whole checkout, so
 * `<repo>/.git` (the `filter.*`, `core.fsmonitor` and `refs/replace` surface)
 * stays writable anyway. Wrapping the commands costs none of that and closes
 * more.
 *
 * Three properties do the work, and each is a decision this module encodes
 * rather than a default it inherits:
 *
 * 1. **The mount is the review temp dir, not the tree the command runs in.**
 *    The dependency farm links OUT of each tree: `exposeDependencies` points
 *    every package in the probe tree's `node_modules` at the review
 *    worktree's copy (measured on a live CI review: 1 722 links). Mounting
 *    one tree would leave all of them dangling. Every tree the pipeline
 *    builds — the review worktree, `-probe`, `-base`, every `-scratch-*` —
 *    is a sibling under `.qwen/tmp`, so one mount covers both ends of every
 *    link while `<repo>/.git` stays outside it.
 * 2. **The environment is an allowlist**, not the inherited one. The PR's
 *    code gets the npm knobs the pipeline sets deliberately and nothing else.
 * 3. **The network is per command kind.** An install needs the registry; a
 *    build and a suite do not. `--network none` keeps loopback, so a suite
 *    that stands up a local fixture server still runs.
 */

import { spawnSync } from 'node:child_process';
import {
  CONTAINER_HOME,
  containerEnv,
  hasRootlessMarker,
  trustedProcessEnv,
} from '../../../utils/container-policy.js';
export {
  CONTAINER_HOME,
  containerEnv,
  hasRootlessMarker,
} from '../../../utils/container-policy.js';

import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { operatorReviewSettings } from './review-settings.js';
import { mountRootFor } from './worktree.js';
import { raiseNpmHeap } from './heap.js';
import { CUSTOM_SANDBOX_IMAGE_ENV_VAR } from '../../../utils/processUtils.js';
import { isFileSourcedEnvKey } from '../../../config/environment.js';
import { readPackageUpSync } from 'read-package-up';
import { CLI_VERSION } from '../../../generated/git-commit.js';
import {
  classifyReviewTrust,
  forceHardwareRequested,
  type ReviewBoundaryExecutionClass,
  type ReviewExecutionBoundary,
  type ReviewSandboxBackend,
  type ReviewTeardownStatus,
  type ReviewTrustInput,
} from './sandbox-trust.js';
import {
  probeHostReviewBackends,
  requestedSandboxBackend,
  selectReviewSandboxBackend,
  type ReviewBackendProbe,
} from './sandbox-backends.js';
import { validateBridgeSocketEndpoint } from './guest-exec-bridge.js';

import {
  CONTAINER_COREPACK_HOME,
  CONTAINER_PNPM_CACHE,
  CONTAINER_PNPM_STAGE,
  EPHEMERAL_COREPACK_HOME,
} from './bwrap-sandbox.js';

export {
  BWRAP_RO_PATHS_ENV,
  CONTAINER_COREPACK_HOME,
  CONTAINER_PNPM_CACHE,
  CONTAINER_PNPM_STAGE,
  CONTAINER_PNPM_STORE,
  EPHEMERAL_COREPACK_HOME,
  bwrapCommand,
  findBwrapBinary,
  probeBwrapRuntime,
  resolveBwrapToolchainMounts,
  type BwrapCommandOptions,
  type ToolchainMountResolution,
} from './bwrap-sandbox.js';

export type {
  ReviewBoundaryExecutionClass,
  ReviewExecutionBoundary,
  ReviewExecutionClass,
  ReviewPrTrust,
  ReviewSandboxBackend,
  ReviewTeardownStatus,
  ReviewTrustInput,
} from './sandbox-trust.js';
export {
  classifyReviewTrust,
  detectReviewMandatoryEscalations,
  forceHardwareRequested,
  trustInputFromPlan,
} from './sandbox-trust.js';
export {
  buildReviewBackendPlan,
  probeHostReviewBackends,
  requestedSandboxBackend,
  selectReviewSandboxBackend,
} from './sandbox-backends.js';
export {
  closeGuestSessionSync,
  executeViaGuestBridge,
  executeViaGuestBridgeSync,
  reapVmWorker,
  validateBridgeSocketEndpoint,
  type GuestExecRequest,
  type GuestExecResult,
  type GuestWorkspaceMode,
} from './guest-exec-bridge.js';

// Re-exported from its old home: `mountRootFor` moved into `worktree.ts` so
// the gates there — `untrustedGitfile`, `untrustedRepositoryFrom` and the
// residue probe's own location check — can DEFAULT to it instead of taking
// it as an argument every call site had to remember to pass. It stays
// importable from here because every one of this pipeline's commands
// already reaches it by this name, and the mount is still this module's
// subject.
export { mountRootFor };
export function runtimeClientEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return trustedProcessEnv(env, isFileSourcedEnvKey);
}

/**
 * Last resort only: the real default is the CLI's own `config.sandboxImageUri`
 * — see `cliSandboxImage`. This literal covers the case where the package
 * manifest cannot be found at all (an unusual install layout), so the argv
 * still names something that exists.
 *
 * Versioned rather than floating on `:latest`, and by tag rather than digest —
 * a digest would go stale in a file nobody updates, and the overrides exist
 * for anyone who needs reproducibility.
 */
const DEFAULT_IMAGE = `ghcr.io/qwenlm/qwen-code:${CLI_VERSION}`;

/** Container runtimes this module knows how to drive, in preference order. */
const RUNTIMES = ['docker', 'podman'] as const;
export type ContainerRuntime = (typeof RUNTIMES)[number];

/**
 * What the operator asked for.
 *
 * - `off` — run the PR's commands directly, as every review does today.
 * - `auto` — use a hardened container when one is available, run directly when not.
 * - `required` — refuse to run the PR's commands unsandboxed. The caller
 *   reports the affected evidence unavailable; it does not abandon the review.
 * - `tiered` — classify PR trust and high-risk changed files into
 *   `trusted-shared-kernel` (hardened container, no host fallback) vs
 *   `hardware-isolated` (firecracker / vfkit / provider-vm, fail-closed with
 *   no downgrade to container or host).
 */
export type SandboxPolicy = 'off' | 'auto' | 'required' | 'tiered';

const POLICIES: readonly string[] = ['off', 'auto', 'required', 'tiered'];

/**
 * The policy for this run.
 *
 * `QWEN_REVIEW_SANDBOX` wins, so CI can require containment without depending
 * on a settings file the runner may not carry. Below it, `review.sandbox` is
 * read through {@link operatorReviewSettings}, which loads the operator scopes
 * ONLY — a repository must not be able to switch off the containment that
 * exists to contain it, and `.qwen/settings.json` is repository content the
 * review reads.
 *
 * The default is `off`: today every review runs the PR's code directly, and
 * turning that into a container by default would change what `npm ci` builds
 * (native modules against a different libc) on machines nobody asked. CI opts
 * in explicitly; a local operator opts in when they want it.
 */
export function sandboxPolicy(
  env: NodeJS.ProcessEnv = process.env,
  // Injected so a test can pin the settings half without a settings file on
  // disk deciding the outcome.
  settings: { sandbox?: string } = operatorReviewSettings(),
  fileSourced: (key: string) => boolean = isFileSourcedEnvKey,
): SandboxPolicy {
  // The env layer is READ, but it may only ever tighten, and only when the
  // value is a real process variable.
  //
  // Both halves are load-bearing, and the first cut had neither. `process.env`
  // is not the operator's alone: `loadEnvironment` walks up from cwd and
  // applies `<repo>/.qwen/.env` — repository content, from the very checkout
  // under review, admitted by default because folder trust starts off. Letting
  // that outrank the setting made the guarantee this module advertises
  // ("a repository cannot switch off the containment that exists to contain
  // it") true of `settings.json` and false in practice: `QWEN_REVIEW_SANDBOX=off`
  // in a committed `.env` disabled it. So a file-sourced value is ignored here,
  // and even a genuine process variable can only raise the policy, never lower
  // it — a CI workflow's `env:` block requiring containment still works, while
  // nothing reachable by the reviewed repository can take it away.
  const raw = env['QWEN_REVIEW_SANDBOX']?.trim().toLowerCase();
  const fromEnv =
    raw && POLICIES.includes(raw) && !fileSourced('QWEN_REVIEW_SANDBOX')
      ? (raw as SandboxPolicy)
      : undefined;
  // Normalised the SAME way as the env value above. It was not, and the
  // asymmetry fell on the wrong side: `"Required"` — or a trailing space — in
  // settings.json matched no policy, resolved to `off`, and silently disabled
  // the containment the operator had just asked for. Settings is the
  // documented way to turn this on (the environment can only tighten), so the
  // unnormalised half was the half operators actually use.
  const setting = settings.sandbox?.trim().toLowerCase();
  const fromSettings =
    setting && POLICIES.includes(setting)
      ? (setting as SandboxPolicy)
      : undefined;
  const strictest = (a: SandboxPolicy, b: SandboxPolicy) =>
    POLICIES.indexOf(a) >= POLICIES.indexOf(b) ? a : b;
  if (fromEnv && fromSettings) return strictest(fromEnv, fromSettings);
  return fromEnv ?? fromSettings ?? 'off';
}

let probed: ContainerRuntime | null | undefined;

/**
 * The first runtime whose daemon actually answers, or null.
 *
 * `<rt> info` rather than presence on `PATH`: a docker client with no
 * reachable daemon is the shape that otherwise fails deep inside the first
 * command, after an install has already burned minutes — the same reason
 * `qwen-autofix.yml` preflights the daemon before its sandboxed agent starts.
 */
export function containerRuntime(): ContainerRuntime | null {
  if (probed !== undefined) return probed;
  probed = firstAnsweringRuntime(daemonAnswers);
  return probed;
}

/**
 * The decision, separated from the memo and the spawn so it can be asked.
 *
 * Order is the whole content: `RUNTIMES` is tried in sequence and the first
 * one whose daemon answers wins, so a client installed but not running never
 * shadows one that is.
 */
export function firstAnsweringRuntime(
  answers: (runtime: ContainerRuntime) => boolean,
): ContainerRuntime | null {
  for (const runtime of RUNTIMES) {
    if (answers(runtime)) return runtime;
  }
  return null;
}

/** `<rt> info` — a real round trip to the daemon, not presence on `PATH`. */
function daemonAnswers(runtime: ContainerRuntime): boolean {
  const r = spawnSync(runtime, ['info'], {
    stdio: 'ignore',
    timeout: 30_000,
    env: runtimeClientEnv(),
  });
  return !r.error && r.status === 0;
}

/**
 * Whether the runtime maps container uids through a USER NAMESPACE.
 *
 * Rootless podman (its default install mode) and rootless docker run the whole
 * engine inside the invoking user's namespace: container uid 0 is the invoking
 * host user, and every other container uid lands on a host SUBUID around
 * 100000. So the `--user uid:gid` below, which is exactly right on a rootful
 * engine, is exactly wrong here — the container process becomes a stranger to
 * the host-created tree it is mounted on. `npm ci` cannot create `node_modules`
 * inside it (host uid owns it at mode 755, the container is "other"), so the
 * review reports an install failure with no evidence at all — strictly worse
 * than the direct path this feature replaced. And what the container DOES
 * create in the mount comes out subuid-owned, which the host sweeps cannot
 * remove: the cross-run residue `--user` is here to prevent.
 *
 * Dropping `--user` under rootless is not a weakening. The container's root IS
 * the invoking user on the host — the same uid `--user` was naming, reached the
 * way this engine reaches it — so the files land host-owned and sweepable, and
 * nothing gains a host privilege the operator did not already have.
 *
 * Unknown answers rootful, which keeps `--user`. The two failure directions are
 * not symmetric: guessing rootful on a rootless host breaks the run loudly,
 * while guessing rootless on a ROOTFUL one silently runs the reviewed code as
 * real uid 0 with this mount writable, and leaves root-owned residue behind.
 * A probe that cannot answer must not pick the silent one.
 */
export function runtimeIsRootless(
  runtime: ContainerRuntime,
  read: (rt: ContainerRuntime) => string = cachedInfoDocument,
): boolean {
  return hasRootlessMarker(read(runtime));
}

/**
 * The runtime's `info` document, or an empty string if it could not be had.
 *
 * Empty is what makes the unknown case answer rootful WITHOUT a decision: an
 * empty document carries no marker, so the predicate above says false on its
 * own, and there is no second code path holding a literal that a mutant could
 * flip the other way. The direction matters — see `runtimeIsRootless`.
 */
export function readInfoDocument(runtime: ContainerRuntime): string {
  try {
    const r = spawnSync(runtime, ['info', '--format', '{{json .}}'], {
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: runtimeClientEnv(),
    });
    if (r.error || r.status !== 0) return '';
    return String(r.stdout ?? '');
  } catch {
    return '';
  }
}

/** One `info` spawn per runtime per process, not one per command. */
function cachedInfoDocument(runtime: ContainerRuntime): string {
  const cached = infoDocuments.get(runtime);
  if (cached !== undefined) return cached;
  const doc = readInfoDocument(runtime);
  infoDocuments.set(runtime, doc);
  return doc;
}

const infoDocuments = new Map<ContainerRuntime, string>();

/** What a caller must do with one command. */
export type SandboxVerdict =
  | { kind: 'direct'; disclose?: string }
  | { kind: 'container'; runtime: ContainerRuntime }
  | { kind: 'bwrap'; bwrapPath: string }
  | {
      kind: 'microvm';
      backend: 'firecracker' | 'vfkit';
      socketPath: string;
      workerPidFile?: string;
    }
  | { kind: 'refused'; reason: string };

/**
 * Decide once, for this run, how the PR's commands are to be executed.
 *
 * `SANDBOX` set means this process is ALREADY inside the CLI's own sandbox
 * (`sandbox.ts` sets it to the seatbelt profile or the container name), so a
 * container here would be a container inside a container: the outer boundary
 * is the one the operator asked for, and this returns `direct`.
 */
export function sandboxVerdict(
  policy: SandboxPolicy = sandboxPolicy(),
  env: NodeJS.ProcessEnv = process.env,
  // Injected so a test's outcome does not depend on whether the machine
  // running it happens to have a daemon — this decides whether the reviewed
  // code is contained, and a test that answers differently on two machines
  // pins nothing.
  probe: () => ContainerRuntime | null = containerRuntime,
  trustContext?: ReviewTrustInput,
  hostProbe?: ReviewBackendProbe,
  fileSourced: (key: string) => boolean = isFileSourcedEnvKey,
): SandboxVerdict {
  const forceHardware = forceHardwareRequested(env, fileSourced);
  const requestedBackend = requestedSandboxBackend(env, fileSourced);
  const resolveHostProbe = (): ReviewBackendProbe =>
    hostProbe ?? probeHostReviewBackends(env, fileSourced);

  if (policy === 'tiered' || forceHardware) {
    const trust = classifyReviewTrust(trustContext, env, fileSourced);
    const selection = selectReviewSandboxBackend({
      executionClass: trust.executionClass,
      requestedBackend,
      containerRuntime:
        trust.executionClass === 'trusted-shared-kernel' &&
        requestedBackend !== 'bwrap'
          ? probe()
          : null,
      hostProbe,
      probeHost: resolveHostProbe,
      prTrust: trust.prTrust,
      downgradeReasons: trust.downgradeReasons,
    });
    if (selection.kind === 'container') {
      return { kind: 'container', runtime: selection.runtime };
    }
    if (selection.kind === 'bwrap') {
      return { kind: 'bwrap', bwrapPath: selection.bwrapPath };
    }
    if (selection.kind === 'hardware-bridge') {
      return {
        kind: 'microvm',
        backend: selection.backend,
        socketPath: selection.socketPath,
        ...(selection.workerPidFile
          ? { workerPidFile: selection.workerPidFile }
          : {}),
      };
    }
    const reasons =
      trust.escalationReasons.length > 0 ||
      (trust.downgradeReasons?.length ?? 0) > 0
        ? ` [${[...trust.escalationReasons, ...(trust.downgradeReasons ?? [])].join(', ')}]`
        : '';
    return {
      kind: 'refused',
      reason: `tiered sandbox (${trust.prTrust} -> ${trust.executionClass}${reasons}): ${selection.reason}`,
    };
  }

  // NOTE: `SANDBOX` being set is NOT a shortcut past the policy. The first cut
  // returned `direct` for it, reasoning that the outer boundary is the one the
  // operator asked for — which is wrong for the property this module is about.
  // The CLI's own sandbox constrains the filesystem and the network; it hands
  // the child `process.env` entire, secrets included, and stripping those is
  // half of what `required` promises. An already-sandboxed session that also
  // wants an env allowlist gets it the same way everyone else does: the probe
  // below finds a runtime or it does not, and `required` refuses if it does
  // not. The disclosure survives on the direct path, where it is useful.
  if (policy === 'off') {
    return {
      kind: 'direct',
      disclose:
        'the PR’s own build and test commands ran as you, in your environment — ' +
        'set review.sandbox to "auto", "required", or "tiered" to isolate them',
    };
  }

  if (
    requestedBackend === 'firecracker' ||
    requestedBackend === 'vfkit' ||
    requestedBackend === 'provider-vm'
  ) {
    const selection = selectReviewSandboxBackend({
      executionClass: 'hardware-isolated',
      requestedBackend,
      containerRuntime: null,
      hostProbe,
      probeHost: resolveHostProbe,
    });
    if (selection.kind === 'hardware-bridge') {
      return {
        kind: 'microvm',
        backend: selection.backend,
        socketPath: selection.socketPath,
        ...(selection.workerPidFile
          ? { workerPidFile: selection.workerPidFile }
          : {}),
      };
    }
    return {
      kind: 'refused',
      reason:
        selection.kind === 'container' || selection.kind === 'bwrap'
          ? `requested hardware backend "${requestedBackend}" cannot fall back to a shared-kernel backend`
          : selection.reason,
    };
  }

  if (requestedBackend === 'bwrap') {
    const bwrapPath = resolveHostProbe().bwrapPath;
    if (bwrapPath) return { kind: 'bwrap', bwrapPath };
    if (policy === 'required') {
      return {
        kind: 'refused',
        reason:
          'review.sandbox is "required" and QWEN_REVIEW_SANDBOX_BACKEND=bwrap was requested, but Linux bubblewrap (bwrap with user/pid/net namespaces) is unavailable',
      };
    }
    return {
      kind: 'direct',
      disclose:
        'QWEN_REVIEW_SANDBOX_BACKEND=bwrap was requested, but Linux bubblewrap is unavailable, so the PR’s commands ran directly',
    };
  }

  const runtime = probe();
  if (runtime) return { kind: 'container', runtime };

  if (requestedBackend === 'auto') {
    const bwrapPath = resolveHostProbe().bwrapPath;
    if (bwrapPath) return { kind: 'bwrap', bwrapPath };
  }

  if (policy === 'required') {
    return {
      kind: 'refused',
      reason:
        'review.sandbox is "required" and no container runtime answered ' +
        `(tried ${RUNTIMES.join(', ')}${requestedBackend === 'auto' ? ', bwrap' : ''})` +
        (env['SANDBOX']
          ? ' — this session is itself sandboxed, which constrains the ' +
            'filesystem but still hands the PR’s commands this process’s ' +
            'environment, so it does not satisfy "required"'
          : ''),
    };
  }
  return {
    kind: 'direct',
    disclose: env['SANDBOX']
      ? 'no container runtime answered; the PR’s commands ran inside this session’s own sandbox, which does not strip its environment'
      : 'no container runtime answered, so the PR’s commands ran directly',
  };
}

/**
 * The one place a `required` / `tiered` refusal becomes an outcome.
 *
 * `sandboxVerdict` can say `refused`, and the first cut left acting on it to
 * "the caller" — where no caller acted, so `required` ran the reviewed code
 * unsandboxed with the full environment and the policy meant nothing. It has
 * to be decided ONCE, at the top of a phase, before anything executes:
 *
 * - the two spawn sites cannot refuse usefully — by the time they are reached
 *   the phase has committed to producing a verdict, and a per-command refusal
 *   would read as a build failure rather than as absent evidence;
 * - one of them is not even on the path. When the toolchain cannot be scoped
 *   (a yarn/bun repo, no npm or pnpm lockfile — `unsupportedReport`), the
 *   pipeline hands the install/build/test to the AGENT's own shell, which
 *   never passes through `run()` at all. A gate at the spawn would leave that
 *   route wide open under the very policy that forbids it.
 *
 * Returns the reason when the phase must not execute the reviewed repository's
 * code, or null when it may.
 */
export function refuseUnsandboxedPhase(
  // The tree this phase would execute in. Required, because "is a runtime
  // running" is the wrong question — see below.
  root: string,
  verdict?: SandboxVerdict,
  mountRoot: (cwd: string) => string | null = mountRootFor,
  policy: SandboxPolicy = sandboxPolicy(),
  trustContext?: ReviewTrustInput,
): string | null {
  const resolvedVerdict =
    verdict ??
    sandboxVerdict(policy, process.env, containerRuntime, trustContext);
  if (resolvedVerdict.kind === 'refused') return resolvedVerdict.reason;
  if (resolvedVerdict.kind === 'direct') return null;
  if (resolvedVerdict.kind === 'microvm') {
    // MicroVM bridge packs workspace files by content over UDS/vsock instead of
    // RW-mounting a host temp dir, so `.qwen/tmp` mountability is not required;
    // the bridge socket itself must remain a non-symlinked Unix socket.
    const check = validateBridgeSocketEndpoint(resolvedVerdict.socketPath);
    return check.ok
      ? null
      : `microVM bridge (${resolvedVerdict.backend}) unavailable: ${check.reason}`;
  }
  // Only `required` and `tiered` turn an unmountable tree into a refusal. Under
  // `auto` the contract is "contain it when that is possible" — a `/review` of
  // a local checkout has no layout to mount, and refusing there would take the
  // build/test and efficacy evidence away from every local review the moment a
  // daemon happened to be running. The first cut of this branch refused
  // regardless of policy and said "required" in a message `auto` could reach.
  if (policy !== 'required' && policy !== 'tiered') return null;
  // A runtime answering is not containment. The first cut asked only whether
  // one did, and every route the container cannot actually serve still ran the
  // reviewed code with the full environment under `required`: a `/review` of a
  // local checkout has no `.qwen/tmp` layout to mount, so `mountRootFor`
  // returns null, the command falls through to the direct spawn, and the
  // report is indistinguishable from a contained run. The question the policy
  // asks is whether THIS phase can be contained, and the mount is the half
  // that can fail while the runtime is healthy.
  if (mountRoot(root) === null) {
    const boundaryLabel =
      resolvedVerdict.kind === 'bwrap' ? 'bwrap' : 'container';
    return (
      `review.sandbox is "${policy}" and this tree cannot be mounted: it is ` +
      `not under a review temp dir (${root}), which is the layout the ` +
      `${boundaryLabel} boundary is built on — a review of a local checkout has no ` +
      'such layout, so its commands cannot be contained'
    );
  }
  return null;
}

/**
 * Phase gate for review subcommands that execute reviewed code directly on the
 * host via tmux/bash (`drive`, `ab-drive`, `capture-tui`) and therefore cannot
 * provide a container or hardware-isolated boundary.
 *
 * Refuses fail-closed under `required`, `tiered`, or operator
 * `QWEN_REVIEW_FORCE_HARDWARE=1`. Returns `null` under `off`/`auto`.
 */
export function refuseHostExecutionPhase(
  opts: {
    policy?: SandboxPolicy;
    env?: NodeJS.ProcessEnv;
    trustContext?: ReviewTrustInput;
    fileSourced?: (key: string) => boolean;
  } = {},
): string | null {
  const env = opts.env ?? process.env;
  const fileSourced = opts.fileSourced ?? isFileSourcedEnvKey;
  const policy = opts.policy ?? sandboxPolicy(env, undefined, fileSourced);
  const forceHardware = forceHardwareRequested(env, fileSourced);
  if (policy !== 'required' && policy !== 'tiered' && !forceHardware) {
    return null;
  }
  const trigger = forceHardware
    ? 'QWEN_REVIEW_FORCE_HARDWARE=1'
    : `review.sandbox is "${policy}"`;
  let trustSuffix = '';
  if (opts.trustContext !== undefined) {
    const trust = classifyReviewTrust(opts.trustContext, env, fileSourced);
    const reasons =
      trust.escalationReasons.length > 0 ||
      (trust.downgradeReasons?.length ?? 0) > 0
        ? ` [${[...trust.escalationReasons, ...(trust.downgradeReasons ?? [])].join(', ')}]`
        : '';
    trustSuffix = ` (${trust.prTrust} -> ${trust.executionClass}${reasons})`;
  }
  return (
    `${trigger}${trustSuffix} and ` +
    'host tmux execution cannot provide an isolated sandbox boundary — refusing ' +
    'to run untrusted commands directly on the host'
  );
}

/**
 * Builds the structured `executionBoundary` record embedded into review
 * execution reports (`build-test`, `test-efficacy`, `test-delta`, `drive`,
 * `ab-drive`).
 */
export function describeExecutionBoundary(opts: {
  policy?: SandboxPolicy;
  verdict?: SandboxVerdict;
  backend?: ReviewSandboxBackend;
  trustContext?: ReviewTrustInput;
  teardownStatus?: ReviewTeardownStatus;
  note?: string;
  env?: NodeJS.ProcessEnv;
  fileSourced?: (key: string) => boolean;
}): ReviewExecutionBoundary {
  const env = opts.env ?? process.env;
  const fileSourced = opts.fileSourced ?? isFileSourcedEnvKey;
  const policy = opts.policy ?? sandboxPolicy(env, undefined, fileSourced);
  // No trust context means this execution was never classified — saying
  // `unknown -> hardware-isolated` here would contradict a `direct` backend
  // and describe a rule that was never applied.
  const trust =
    opts.trustContext === undefined
      ? null
      : classifyReviewTrust(opts.trustContext, env, fileSourced);
  const executionClass: ReviewBoundaryExecutionClass =
    trust?.executionClass ?? 'unclassified';
  const backend: ReviewSandboxBackend =
    opts.backend ??
    (opts.verdict?.kind === 'container'
      ? 'container'
      : opts.verdict?.kind === 'bwrap'
        ? 'bwrap'
        : opts.verdict?.kind === 'microvm'
          ? opts.verdict.backend
          : opts.verdict?.kind === 'refused'
            ? 'refused'
            : 'direct');
  const effectiveNote =
    opts.note ??
    (policy !== 'off' &&
    opts.verdict?.kind === 'direct' &&
    opts.verdict.disclose
      ? opts.verdict.disclose
      : undefined);
  return {
    policy,
    prTrust: trust?.prTrust ?? 'unknown',
    executionClass,
    backend,
    escalationReasons: trust?.escalationReasons ?? [],
    ...(trust?.downgradeReasons?.length
      ? { downgradeReasons: trust.downgradeReasons }
      : {}),
    ...(opts.teardownStatus !== undefined
      ? { teardownStatus: opts.teardownStatus }
      : {}),
    ...(effectiveNote !== undefined ? { note: effectiveNote } : {}),
  };
}

/** Whether one command needs the network. */
export type CommandKind = 'install' | 'build' | 'test';

/**
 * Whether a hand-off report must become a refusal.
 *
 * The hand-off — `toolchain: "unsupported"`, which the brief reads as "install
 * and build it yourself" — is an execution that leaves this process for an
 * agent's own shell, contained by nothing here. Under `required` / `tiered`
 * that is the one route the phase gate cannot catch, because the gate passes
 * exactly when a runtime answered and the tree is mountable, which is when a
 * repo the adapters cannot scope still reaches the hand-off.
 *
 * A predicate, and exported, because the first attempt at this lived inline as
 * `!applicable` — the filtered adapter ARRAY, never falsy — and shipped as dead
 * code that no test could see.
 */
export function handOffRefused(
  toolchain: string,
  policy: SandboxPolicy = sandboxPolicy(),
  env: NodeJS.ProcessEnv = process.env,
  fileSourced: (key: string) => boolean = isFileSourcedEnvKey,
): boolean {
  return (
    toolchain === 'unsupported' &&
    (policy === 'required' ||
      policy === 'tiered' ||
      forceHardwareRequested(env, fileSourced))
  );
}

/**
 * The path a tree has INSIDE the container.
 *
 * The bind mount is created from the root's realpath, so a tree named by a
 * path that differs from its canonical spelling — `/var` against
 * `/private/var` on macOS is the everyday case — is present in the container
 * under the canonical name only. Handing `--workdir` the lexical spelling
 * then names a directory the container does not have, and every command
 * fails before it starts.
 *
 * Null when neither the tree NOR its parent can be canonicalised — a tree
 * whose directory went away under a cancelled run. Not the same question as
 * `mountRootFor`'s: that one decides whether a root can be mounted at all,
 * this one only spells a path that already lives under one.
 */
export function containerPathFor(cwd: string): string | null {
  const resolved = resolve(cwd);
  try {
    return realpathSync(resolved);
  } catch {
    // Not created yet — a probe tree named before it is built. Its PARENT is,
    // and the mount uses the parent's canonical spelling, so canonicalise that
    // and re-attach the leaf.
    try {
      return join(realpathSync(dirname(resolved)), basename(resolved));
    } catch {
      return null;
    }
  }
}

export interface ContainerCommandOptions {
  /** Where the command runs — a tree under `tmpDir`. */
  cwd: string;
  /** The container's name, so a timeout can reach it — see `containerName`. */
  name: string;
  /** The review temp dir (`<repo>/.qwen/tmp`): the mount, and the farm's far end. */
  tmpDir: string;
  kind: CommandKind;
  /**
   * The heap a build or an install gets — the number `declaredBuildHeapMb`
   * read from the root build script, never an inherited `NODE_OPTIONS`.
   * Ignored for a test.
   */
  heapMb?: number;
  /**
   * The tree's own npm `node-options`, as npm inside the container computes
   * them (`npmNodeOptions`, asked in the environment `containerCommandEnv`
   * builds), which it hands a lifecycle script in place of `NODE_OPTIONS`.
   * Raised to `heapMb` with the rest kept, never replaced.
   */
  npmNodeOptions?: string;
  runtime: ContainerRuntime;
  image: string;
  /**
   * Optional host-owned, per-run corepack cache directory (outside `tmpDir`).
   * Mounted RW ONLY on `kind: 'install'` and RO on `build`/`test`.
   */
  corepackDir?: string;
  /**
   * Optional host-owned, per-run pnpm staging directory (outside `tmpDir`).
   * Mounted at `/qwen-review-pnpm` so Phase 1 (`pnpm fetch --ignore-scripts
   * --ignore-pnpmfile`) and Phase 2 (`pnpm install --frozen-lockfile --offline`)
   * share a throwaway store and metadata cache without cross-run persistence.
   */
  pnpmStageDir?: string;
  /**
   * Whether `runtime` maps uids through a user namespace — see
   * `runtimeIsRootless`. Passed IN rather than probed here so the argv this
   * builds stays a pure function of its inputs, and so both call sites answer
   * the question once per review instead of once per command.
   */
  rootless: boolean;
}

/**
 * The argv that runs `command` in a container, for `spawnSync` WITHOUT a
 * shell — the command itself still reaches a shell, inside.
 */
let containerSeq = 0;

/** A name no other run of this pipeline can collide with. */
export function containerName(): string {
  return `qwen-review-${process.pid}-${Date.now().toString(36)}-${containerSeq++}`;
}

/**
 * Whether a boxed spawn left its container behind.
 *
 * `status === null` is exactly "the client did not exit normally", and it is
 * one condition rather than a list of causes on purpose: the first cut reaped
 * on `spawnTimedOut` alone, which is true for ETIMEDOUT and false for a
 * `maxBuffer` overflow — and a reviewed command writing 64 MB to stdout is a
 * postinstall away. The two call sites had drifted to different conditions,
 * which is how one of them came to miss a case the other caught.
 *
 * A normal exit needs no reaping: `--rm` has already fired. A client that
 * never spawned has no container, and the reap is a silent no-op.
 */
export function boxedRunLeftContainer(status: number | null): boolean {
  return status === null;
}

/**
 * Kill a container the deadline could not.
 *
 * Best-effort by construction: this runs after a timeout has already cost the
 * phase its result, so a failure here must not become a second one. What it
 * must not do is nothing — see `containerCommand`'s `--name` comment for what
 * survives otherwise.
 */
export function killContainer(
  runtime: ContainerRuntime,
  name: string,
  spawn: typeof spawnSync = spawnSync,
): void {
  try {
    spawn(runtime, ['rm', '-f', name], {
      stdio: 'ignore',
      timeout: 30_000,
      env: runtimeClientEnv(),
    });
  } catch {
    // Nothing to add: the caller is already reporting the timeout.
  }
}

/** Bounded PID ceiling for lightweight review containers (stops fork bombs while fitting concurrent Vitest/esbuild workers). */
export const CONTAINER_PIDS_LIMIT = 512;

export interface ContainerReapResult {
  status: ReviewTeardownStatus;
  detail?: string;
}

/**
 * Kill a container the deadline could not, then verify via `inspect` that it
 * is no longer running. Returns a verifiable `ReviewTeardownStatus` so callers
 * can surface leaked containers instead of silently ignoring teardown failure.
 */
export function reapContainer(
  runtime: ContainerRuntime,
  name: string,
  spawn: typeof spawnSync = spawnSync,
): ContainerReapResult {
  let rmFailedDetail: string | undefined;
  try {
    const rm = spawn(runtime, ['rm', '-f', name], {
      encoding: 'utf8',
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 30_000,
      env: runtimeClientEnv(),
    });
    if (rm.error) {
      rmFailedDetail = `${runtime} rm -f ${name} error: ${rm.error.message}`;
    } else if (rm.status !== 0) {
      const rmErr = String(rm.stderr ?? '').trim();
      rmFailedDetail = `${runtime} rm -f ${name} exited ${String(rm.status)}${rmErr ? `: ${rmErr}` : ''}`;
    }
  } catch (err) {
    return {
      status: 'failed',
      detail: `failed to invoke ${runtime} rm -f ${name}: ${(err as Error).message}`,
    };
  }
  try {
    const inspect = spawn(
      runtime,
      ['inspect', '--format', '{{.State.Running}}', name],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000,
        env: runtimeClientEnv(),
      },
    );
    if (inspect.error) {
      return {
        status: 'failed',
        detail: `could not verify teardown of ${name}: ${inspect.error.message}`,
      };
    }
    const stdout = String(inspect.stdout ?? '')
      .trim()
      .toLowerCase();
    const stderr = String(inspect.stderr ?? '').trim();
    if (inspect.status === 0) {
      if (stdout === 'false') return { status: 'clean' };
      return {
        status: 'failed',
        detail:
          stdout === 'true'
            ? `container ${name} is still running after ${runtime} rm -f`
            : `unexpected ${runtime} inspect output for ${name}: ${JSON.stringify(stdout)}`,
      };
    }
    if (/no such (?:container|object)/i.test(stderr)) {
      return { status: 'clean' };
    }
    if (!rmFailedDetail && stderr === '') {
      return { status: 'clean' };
    }
    return {
      status: 'failed',
      detail:
        `could not confirm removal of ${name} (inspect exited ${String(inspect.status)}` +
        `${stderr ? `: ${stderr}` : ''}` +
        `${rmFailedDetail ? `; ${rmFailedDetail}` : ''})`,
    };
  } catch (err) {
    return {
      status: 'failed',
      detail: `could not verify teardown of ${name}: ${(err as Error).message}`,
    };
  }
}

export function containerCommand(
  command: string,
  opts: ContainerCommandOptions,
): { file: string; args: string[] } {
  const args = [
    'run',
    '--rm',
    '--init',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    `--pids-limit=${CONTAINER_PIDS_LIMIT}`,
    // A NAME, so the deadline has something to aim at. `--rm` fires only when
    // the container exits on its own, and a `spawnSync` timeout kills the
    // runtime CLIENT — measured on docker 29.1.3, an attached client forwards
    // the signal and waits rather than dying, and a workload whose own trap
    // ignores it keeps running with this mount writable, past the budget and
    // past the end of the review. On a persistent runner that is one orphan
    // per malicious review, holding the tree other agents are reading.
    '--name',
    opts.name,
    // One ephemeral container per command, deliberately. A long-lived one per
    // phase would be cheaper by a few hundred milliseconds a run — against a
    // 540-second budget, one to two percent — and would re-introduce exactly
    // the cross-run state this pipeline has spent rounds closing: a tracked
    // file one run rewrote, an ignored plant a sweep honoured. `--rm` is
    // isolation by construction rather than by hygiene.
    '--volume',
    `${opts.tmpDir}:${opts.tmpDir}`,
    '--workdir',
    opts.cwd,
  ];
  if (opts.kind !== 'install') args.push('--network', 'none');
  // The container writes into a mount the HOST pipeline then has to clean up —
  // `node_modules` after an install timeout, the tree itself at `discardWorktree`,
  // the sweeps. The default image runs as root (`node:22-slim`, no `USER`), so
  // without this every one of those hits EACCES and the residue accumulates
  // across reviews: the cross-run-state class this pipeline has spent rounds
  // closing. `utils/sandbox.ts` maps the same pair for the same hazard on the
  // same image lineage, and honours the same opt-out.
  //
  // Known limit, stated rather than papered over: `--user` with a bare
  // uid:gid leaves that uid absent from the container's `/etc/passwd`, so a
  // tool that calls `getpwuid` (rather than reading `$HOME`) still sees an
  // unknown user. `utils/sandbox.ts` avoids that by starting as root and
  // `useradd`-ing the host's ids — machinery this does not need, because what
  // runs here is a shell command, not the CLI whose `os.userInfo()` requires
  // the entry. If a toolchain turns out to need it, that is the shape to copy.
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (
    uid !== undefined &&
    gid !== undefined &&
    // Rootless engines remap this uid to a host subuid, which is the one shape
    // where naming it is worse than not — see `runtimeIsRootless`.
    !opts.rootless &&
    // The opt-out is the operator's, not the repository's: a committed
    // `SANDBOX_SET_UID_GID=false` would put the container back to root and
    // leave root-owned residue the host cannot sweep.
    !(
      !isFileSourcedEnvKey('SANDBOX_SET_UID_GID') &&
      process.env['SANDBOX_SET_UID_GID']?.toLowerCase().trim() === 'false'
    )
  ) {
    args.push('--user', `${uid}:${gid}`);
  }
  // `mode=1777` so the mapped uid owns what it writes there: a tmpfs mounts
  // root-owned by default, and `--user` would then be unable to write its own
  // HOME — the very failure this HOME exists to prevent.
  args.push('--tmpfs', `${CONTAINER_HOME}:rw,mode=1777`);
  if (opts.corepackDir) {
    args.push(
      '--volume',
      `${opts.corepackDir}:${CONTAINER_COREPACK_HOME}:${opts.kind === 'install' ? 'rw' : 'ro'}`,
    );
  }
  if (opts.pnpmStageDir) {
    args.push('--volume', `${opts.pnpmStageDir}:${CONTAINER_PNPM_STAGE}:rw`);
  }
  // Before the image, or the runtime hands them to `sh -lc` as arguments.
  for (const entry of containerCommandEnv(opts)) args.push('--env', entry);
  // npm's own `node-options` — the mounted tree's `.npmrc` can set it, and npm
  // replaces `NODE_OPTIONS` with it — raised only where it sets less, keeping
  // its other options.
  const npm =
    opts.kind === 'test' ||
    opts.heapMb === undefined ||
    opts.npmNodeOptions === undefined
      ? undefined
      : raiseNpmHeap(opts.npmNodeOptions, opts.heapMb);
  if (npm !== undefined) args.push('--env', `npm_config_node_options=${npm}`);
  args.push(opts.image, 'sh', '-lc', command);
  return { file: opts.runtime, args };
}

/**
 * The environment a review command's container gets, as `KEY=value` entries:
 * the `containerEnv` allowlist and, for a build or an install, the declared
 * heap — the channel the direct spawn raises (`buildRunEnv`). Nothing larger
 * can be inherited here: `containerEnv` passes no `NODE_OPTIONS`. The heap is
 * added here, not to `containerEnv`, which subagent workers share. Exported
 * because the host asks npm its `node-options` in this same environment
 * (`npmNodeOptions`).
 */
export function containerCommandEnv(
  opts: Pick<ContainerCommandOptions, 'tmpDir' | 'kind' | 'heapMb'> &
    Partial<Pick<ContainerCommandOptions, 'corepackDir' | 'pnpmStageDir'>>,
): string[] {
  const entries = [
    ...containerEnv(join(opts.tmpDir, '.npm-cache')),
    `COREPACK_HOME=${opts.corepackDir ? CONTAINER_COREPACK_HOME : EPHEMERAL_COREPACK_HOME}`,
  ];
  if (opts.pnpmStageDir) {
    entries.push(`XDG_CACHE_HOME=${CONTAINER_PNPM_CACHE}`);
  }
  if (opts.kind !== 'test' && opts.heapMb !== undefined) {
    entries.push(`NODE_OPTIONS=--max-old-space-size=${opts.heapMb}`);
  }
  return entries;
}

/**
 * Allowlisted environment map for microVM guest execution (same credential-free
 * allowlist as `containerCommandEnv`, with a guest-local cache path so no host
 * path leaks across the VM boundary).
 */
export function guestCommandEnv(
  kind: CommandKind,
  heapMb?: number,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of containerCommandEnv({
    tmpDir: '/tmp/qwen-review-guest',
    kind,
    heapMb,
  })) {
    const eq = entry.indexOf('=');
    if (eq > 0) {
      out[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
  }
  return out;
}

/**
 * The image `qwen --sandbox` itself runs, read from the package manifest that
 * ships with this CLI (`config.sandboxImageUri`) — the same field
 * `sandboxConfig.ts` reads, so the two cannot drift.
 *
 * This is a correction, not a refinement. The first cut hardcoded
 * `ghcr.io/qwenlm/qwen-code/sandbox:latest` and its comment claimed that was
 * "the same image `qwen --sandbox` uses". It is not: the CLI's image is
 * `ghcr.io/qwenlm/qwen-code:<version>`, a different repository path and a
 * pinned tag, and the hardcoded name does not resolve at all — an anonymous
 * manifest request answers 403 where the real one answers 200. Every command
 * of an opted-in review therefore failed at image pull, which nineteen rounds
 * of argv-level review could not see because no container was ever started
 * from that argv.
 *
 * Read once and cached: this is on the per-command path.
 */
function cliSandboxImage(): string | undefined {
  if (manifestImage !== undefined) return manifestImage ?? undefined;
  try {
    const found = readPackageUpSync({
      cwd: dirname(fileURLToPath(import.meta.url)),
    });
    const uri = (
      found?.packageJson as
        | { config?: { sandboxImageUri?: string } }
        | undefined
    )?.config?.sandboxImageUri;
    manifestImage = typeof uri === 'string' && uri.trim() ? uri.trim() : null;
  } catch {
    manifestImage = null;
  }
  return manifestImage ?? undefined;
}

let manifestImage: string | null | undefined;

/**
 * The image the reviewed repository's commands run in.
 *
 * Defaults to the CLI's own sandbox image, which already carries a Node
 * toolchain — literally the same image `qwen --sandbox` resolves, read from
 * the same manifest field, so a repository that builds under one builds under
 * the other. That sentence was here before `cliSandboxImage` existed, when a
 * hardcoded name made it false; it is now a description of the code rather
 * than an intention about it.
 *
 * The parity is over the DEFAULT, not over every channel `--sandbox` reads.
 * An operator who set `QWEN_SANDBOX_IMAGE` in a user-level `~/.qwen/.env` or
 * in `settings.env` loses it here and falls back to that default: the loader
 * records every key it applies from a file without distinguishing the user's
 * own from the reviewed repository's, and this side cannot afford to guess
 * wrong about which one it is holding. Exporting it in the shell keeps
 * parity. Widening that would mean teaching the loader to carry the
 * home-scoped classification it already computes — a change to the loader,
 * not to this pick.
 *
 * `QWEN_REVIEW_SANDBOX_IMAGE` overrides it for a repository whose toolchain
 * needs more (a JDK, a Python, a specific Node major), which is the case this
 * default cannot cover and should not pretend to.
 */
export function reviewSandboxImage(
  env: NodeJS.ProcessEnv = process.env,
  // Injected so a test can tell the manifest apart from the fallback. It
  // cannot otherwise: `DEFAULT_IMAGE`'s tag comes from `CLI_VERSION`, which is
  // generated from the same manifest version, so the two currently produce the
  // SAME string — deleting the manifest lookup falls through to a literal that
  // string-equals it and the suite stays green. That is the mechanism this
  // change exists to add, pinned by nothing until the two can be told apart.
  manifest: () => string | undefined = cliSandboxImage,
): string {
  // File-sourced overrides are ignored for the same reason the policy ignores
  // them, and this one is sharper: the image IS the code the reviewed
  // repository's commands run inside, so a `.env` committed in that repository
  // naming its own image would be arbitrary execution wearing the containment's
  // name.
  const pick = (key: string) =>
    isFileSourcedEnvKey(key) ? undefined : env[key]?.trim();
  return (
    pick('QWEN_REVIEW_SANDBOX_IMAGE') ||
    pick(CUSTOM_SANDBOX_IMAGE_ENV_VAR) ||
    // The operator's own sandbox image, if they configured one for
    // `qwen --sandbox`. Through `pick`, so a repository shipping it in its
    // `.qwen/.env` cannot choose the image its own code runs in.
    pick('QWEN_SANDBOX_IMAGE') ||
    manifest() ||
    DEFAULT_IMAGE
  );
}
