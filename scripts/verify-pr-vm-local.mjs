#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * One-command local hardware-isolated `/verify-pr` orchestrator (Phase 3B).
 *
 * Chains the existing host-owned verification building blocks end-to-end:
 *   1. `discoverLocalVmDefaults()` + `probeHostCapabilities()` + `selectBackend()`
 *   2. `verify-pr-prepare.mjs --execution microvm --context-out <host-path>`
 *   3. `verify-pr-guard.mjs --snapshot` (start)
 *   4. `runHardwareRound({ stageAssets: true, runChecker: true, verifyLivePid: true })`
 *      — launches Firecracker+jailer (Linux) or Seatbelt-confined vfkit (macOS),
 *      runs the guest `qwen` CLI workload over NIC-less vsock ports 52/53/54,
 *      destroys the VM, writes host-only `execution-record.json` and
 *      `boundary.json (mode: "microvm")`, and runs `verify-pr-check.mjs`
 *   5. `verify-pr-guard.mjs --snapshot` (end) + `--compare`
 *
 * Never silently downgrades `hardware-isolated` to `container` or bare `host`,
 * and never accepts model API keys on CLI argv.
 */

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryPoint } from './lib/entry-point.js';
import { validateSocketPathLength } from './verify-pr-vm-collector.mjs';
import {
  GIT_HARDENING,
  GIT_SAFE_ENV_OVERRIDES,
  promisorLazyFetchHardeningError,
} from './verify-pr-prepare.mjs';
import {
  DEFAULT_ALLOWED_MIRRORS,
  DEFAULT_DEP_VSOCK_PORT,
} from './verify-pr-vm-dep-gateway.mjs';
import {
  canonicalizePreservingLeaf,
  discoverLocalVmDefaults,
  probeHostCapabilities,
  profileSatisfies,
} from './verify-pr-vm-host.mjs';
import {
  buildFirecrackerLaunchPlan,
  buildVfkitLaunchPlan,
  defaultReviewThreadsPathForContext,
  runHardwareRound,
  selectBackend,
} from './verify-pr-vm-runner.mjs';

const PREPARE_SCRIPT = fileURLToPath(
  new URL('./verify-pr-prepare.mjs', import.meta.url),
);
const GUARD_SCRIPT = fileURLToPath(
  new URL('./verify-pr-guard.mjs', import.meta.url),
);

const SHA256_RE = /^[0-9a-f]{64}$/;
const OID_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$/;
const DEFAULT_CPUS = 2;
const DEFAULT_MEM_MIB = 2048;
export const PROFILE_DEFAULT_MEM_MIB = Object.freeze({
  standard: DEFAULT_MEM_MIB,
  java: 4096,
  browser: 4096,
  full: 4096,
});
export const PROFILE_DEFAULT_DEP_BUDGETS = Object.freeze({
  standard: null,
  java: Object.freeze({
    maxRequests: 4000,
    maxTotalBytes: 1536 * 1024 * 1024,
  }),
  browser: Object.freeze({
    maxRequests: 1500,
    maxTotalBytes: 1024 * 1024 * 1024,
    maxResponseBytes: 256 * 1024 * 1024,
  }),
  full: Object.freeze({
    maxRequests: 4000,
    maxTotalBytes: 1536 * 1024 * 1024,
    maxResponseBytes: 256 * 1024 * 1024,
  }),
});
const VALID_PREFLIGHT_PROFILES = Object.freeze([
  'standard',
  'java',
  'browser',
  'full',
]);
const VALID_PROFILES = Object.freeze(['auto', ...VALID_PREFLIGHT_PROFILES]);
const JAVA_PR_PATH_RE = /^packages\/(managed-agent-server|sdk-java)\//i;
const BROWSER_PR_PATH_RE = /^packages\/(web-shell|browser-use)\//i;
const DEFAULT_WORKLOAD_TIMEOUT_SEC = 1800;
const DEFAULT_MAX_REQUESTS = 400;
const MIN_FSIZE_BYTES = 4 * 1024 * 1024 * 1024;
const FSIZE_HEADROOM_BYTES = 1024 * 1024 * 1024;
const HASH_CHUNK_BYTES = 256 * 1024;

export function selectProfileForChangedFiles(changedFiles) {
  const matchedJava = [];
  const matchedBrowser = [];
  for (const rawPath of Array.isArray(changedFiles) ? changedFiles : []) {
    if (typeof rawPath !== 'string') continue;
    const normalized = rawPath.replace(/^\.\//, '').trim();
    if (!normalized || /\.md$/i.test(normalized)) continue;
    if (JAVA_PR_PATH_RE.test(normalized)) matchedJava.push(normalized);
    if (BROWSER_PR_PATH_RE.test(normalized)) matchedBrowser.push(normalized);
  }
  let profile = 'standard';
  if (matchedJava.length > 0 && matchedBrowser.length > 0) {
    profile = 'full';
  } else if (matchedJava.length > 0) {
    profile = 'java';
  } else if (matchedBrowser.length > 0) {
    profile = 'browser';
  }
  return { profile, matchedJava, matchedBrowser };
}

const HELP = `Usage:
  node scripts/verify-pr-vm-local.mjs --preflight [--profile standard|java|browser|full] [vm-options]
  node scripts/verify-pr-vm-local.mjs <pr> --repo <owner>/<repo> --pr-clone <dir> \\
    [--profile auto|standard|java|browser|full] \\
    [--model <model-id>] [--upstream-url <url>] [--api-key-file <path>] \\
    [--out-dir <host-dir>] [--jail-base-dir <short-dir>] \\
    [--skip-prepare --context <path> --context-sha256 <64hex>] [--skip-guard] \\
    [--fidelity-probe <host-probe.json> --fidelity-probe-sha256 <64hex>] \\
    [--previous-report <file>] [--local-owner] [--sponsored] [vm-options]

VM options:
  --profile <name>              Golden image profile: auto | standard | java | browser | full
  --backend firecracker|vfkit   Preferred hardware backend (never downgrades)
  --kernel <path>               Golden Linux kernel (non-symlink regular file)
  --rootfs <path>               Golden ext4 rootfs (non-symlink regular file)
  --initramfs <path>            Golden initramfs (required for macOS vfkit)
  --manifest <path>             Golden image manifest JSON (pins imageSha256 & profile; required for java/browser/full)
  --firecracker-bin <path>      Explicit firecracker binary (non-symlink)
  --jailer-bin <path>           Explicit jailer binary (non-symlink)
  --vfkit-bin <path>            Explicit vfkit binary (non-symlink)
  --vmm-uid <n>                 Linux non-root VMM UID (default: 65534)
  --vmm-gid <n>                 Linux non-root VMM GID (default: /dev/kvm group or 65534)
  --cpus <n>                    Guest vCPU count (default: ${DEFAULT_CPUS})
  --mem-mib <n>                 Guest RAM in MiB (default: ${DEFAULT_MEM_MIB} standard, 4096 java/browser/full)
  --workload-timeout <sec>      Guest workload timeout in seconds (default: ${DEFAULT_WORKLOAD_TIMEOUT_SEC})
  --max-requests <n>            Per-round model proxy request cap (default: ${DEFAULT_MAX_REQUESTS})
  --enable-dep-gateway          Enable opt-in host allowlist dependency gateway (vsock port 55)
  --dep-npm-mirror <url>        Override npm mirror URL for dependency gateway (implies --enable-dep-gateway)
  --dep-maven-mirror <url>      Override Maven mirror URL for dependency gateway (implies --enable-dep-gateway)
  --dep-allow-host <host>       Additional allowlisted redirect/CDN hostname (implies --enable-dep-gateway)

Model API key is never accepted on CLI argv; provide REVIEW_OPENAI_API_KEY in
the environment or store it in a mode-600 file at --api-key-file /
REVIEW_OPENAI_KEY_FILE (default: ~/.config/qwen-verify/review-openai-key).
`;

function parsePositiveInt(label, raw) {
  if (!/^[1-9]\d*$/.test(String(raw))) {
    return { value: null, error: `${label} must be a positive integer` };
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0) {
    return { value: null, error: `${label} must be a positive safe integer` };
  }
  return { value: num, error: null };
}

export function parseLocalCliArgs(argv) {
  const opts = {
    help: false,
    preflight: false,
    pr: null,
    repo: null,
    prClone: null,
    model: null,
    upstreamUrl: null,
    apiKeyFile: null,
    outDir: null,
    jailBaseDir: null,
    skipPrepare: false,
    contextPath: null,
    contextSha256: null,
    fidelityProbePath: null,
    fidelityProbeSha256: null,
    skipGuard: false,
    previousReportPath: null,
    localOwner: false,
    sponsored: false,
    profile: 'standard',
    preferredBackend: null,
    kernelPath: null,
    rootfsPath: null,
    initramfsPath: null,
    manifestPath: null,
    firecrackerBin: null,
    jailerBin: null,
    vfkitBin: null,
    vmmUid: null,
    vmmGid: null,
    cpus: DEFAULT_CPUS,
    memMib: null,
    workloadTimeout: DEFAULT_WORKLOAD_TIMEOUT_SEC,
    maxRequests: DEFAULT_MAX_REQUESTS,
    enableDepGateway: false,
    depNpmMirror: null,
    depMavenMirror: null,
    depAllowedHosts: [],
    error: null,
  };

  const take = (flag, idx) => {
    const val = argv[idx + 1];
    if (val === undefined || val.trim() === '' || val.startsWith('--')) {
      opts.error = `missing value for ${flag}`;
      return null;
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      return opts;
    } else if (arg === '--api-key' || arg.startsWith('--api-key=')) {
      opts.error =
        '--api-key is refused on CLI argv; pass REVIEW_OPENAI_API_KEY in env or use --api-key-file';
      return opts;
    } else if (arg === '--preflight') {
      opts.preflight = true;
    } else if (arg === '--skip-prepare') {
      opts.skipPrepare = true;
    } else if (arg === '--skip-guard') {
      opts.skipGuard = true;
    } else if (arg === '--local-owner') {
      opts.localOwner = true;
    } else if (arg === '--sponsored') {
      opts.sponsored = true;
    } else if (arg === '--enable-dep-gateway') {
      opts.enableDepGateway = true;
    } else if (arg === '--dep-npm-mirror') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.depNpmMirror = v;
      opts.enableDepGateway = true;
      i += 1;
    } else if (arg === '--dep-maven-mirror') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.depMavenMirror = v;
      opts.enableDepGateway = true;
      i += 1;
    } else if (arg === '--profile') {
      const v = take(arg, i);
      if (v === null) return opts;
      if (!VALID_PROFILES.includes(v)) {
        opts.error = `--profile must be ${VALID_PROFILES.join(' | ')}`;
        return opts;
      }
      opts.profile = v;
      i += 1;
    } else if (arg === '--dep-allow-host') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.depAllowedHosts.push(v);
      opts.enableDepGateway = true;
      i += 1;
    } else if (arg === '--repo') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.repo = v;
      i += 1;
    } else if (arg === '--pr-clone') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.prClone = v;
      i += 1;
    } else if (arg === '--model') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.model = v;
      i += 1;
    } else if (arg === '--upstream-url') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.upstreamUrl = v;
      i += 1;
    } else if (arg === '--api-key-file') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.apiKeyFile = v;
      i += 1;
    } else if (arg === '--out-dir') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.outDir = v;
      i += 1;
    } else if (arg === '--jail-base-dir') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.jailBaseDir = v;
      i += 1;
    } else if (arg === '--context') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.contextPath = v;
      i += 1;
    } else if (arg === '--context-sha256') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.contextSha256 = v;
      i += 1;
    } else if (arg === '--fidelity-probe') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.fidelityProbePath = v;
      i += 1;
    } else if (arg === '--fidelity-probe-sha256') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.fidelityProbeSha256 = v;
      i += 1;
    } else if (arg === '--previous-report') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.previousReportPath = v;
      i += 1;
    } else if (arg === '--backend') {
      const v = take(arg, i);
      if (v === null) return opts;
      if (v !== 'firecracker' && v !== 'vfkit') {
        opts.error = '--backend must be firecracker | vfkit';
        return opts;
      }
      opts.preferredBackend = v;
      i += 1;
    } else if (arg === '--kernel') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.kernelPath = v;
      i += 1;
    } else if (arg === '--rootfs') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.rootfsPath = v;
      i += 1;
    } else if (arg === '--initramfs') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.initramfsPath = v;
      i += 1;
    } else if (arg === '--manifest') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.manifestPath = v;
      i += 1;
    } else if (arg === '--firecracker-bin') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.firecrackerBin = v;
      i += 1;
    } else if (arg === '--jailer-bin') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.jailerBin = v;
      i += 1;
    } else if (arg === '--vfkit-bin') {
      const v = take(arg, i);
      if (v === null) return opts;
      opts.vfkitBin = v;
      i += 1;
    } else if (arg === '--vmm-uid') {
      const v = take(arg, i);
      if (v === null) return opts;
      const p = parsePositiveInt('--vmm-uid', v);
      if (p.error) {
        opts.error = p.error;
        return opts;
      }
      opts.vmmUid = p.value;
      i += 1;
    } else if (arg === '--vmm-gid') {
      const v = take(arg, i);
      if (v === null) return opts;
      const p = parsePositiveInt('--vmm-gid', v);
      if (p.error) {
        opts.error = p.error;
        return opts;
      }
      opts.vmmGid = p.value;
      i += 1;
    } else if (arg === '--cpus') {
      const v = take(arg, i);
      if (v === null) return opts;
      const p = parsePositiveInt('--cpus', v);
      if (p.error) {
        opts.error = p.error;
        return opts;
      }
      opts.cpus = p.value;
      i += 1;
    } else if (arg === '--mem-mib') {
      const v = take(arg, i);
      if (v === null) return opts;
      const p = parsePositiveInt('--mem-mib', v);
      if (p.error) {
        opts.error = p.error;
        return opts;
      }
      opts.memMib = p.value;
      i += 1;
    } else if (arg === '--workload-timeout') {
      const v = take(arg, i);
      if (v === null) return opts;
      const p = parsePositiveInt('--workload-timeout', v);
      if (p.error) {
        opts.error = p.error;
        return opts;
      }
      opts.workloadTimeout = p.value;
      i += 1;
    } else if (arg === '--max-requests') {
      const v = take(arg, i);
      if (v === null) return opts;
      const p = parsePositiveInt('--max-requests', v);
      if (p.error) {
        opts.error = p.error;
        return opts;
      }
      opts.maxRequests = p.value;
      i += 1;
    } else if (/^[1-9]\d*$/.test(arg) && opts.pr === null) {
      opts.pr = Number(arg);
    } else {
      opts.error = `unexpected argument: ${arg}`;
      return opts;
    }
  }

  if (opts.preflight) {
    if (opts.profile === 'auto') {
      opts.error =
        '--profile auto requires a PR round; pass an explicit profile (standard | java | browser | full) with --preflight';
    }
    return opts;
  }

  if (!Number.isSafeInteger(opts.pr) || opts.pr <= 0) {
    opts.error = 'a positive PR number is required (or pass --preflight)';
    return opts;
  }
  if (!opts.repo || !REPO_RE.test(opts.repo)) {
    opts.error = '--repo <owner>/<repo> is required';
    return opts;
  }
  if (!opts.prClone) {
    opts.error = '--pr-clone <dir> is required';
    return opts;
  }
  if (opts.skipPrepare) {
    if (!opts.contextPath || !opts.contextSha256) {
      opts.error =
        '--skip-prepare requires both --context <path> and --context-sha256 <64hex>';
      return opts;
    }
    if (!SHA256_RE.test(opts.contextSha256)) {
      opts.error = '--context-sha256 must be a 64-char lowercase hex digest';
      return opts;
    }
  } else if (opts.contextPath || opts.contextSha256) {
    opts.error =
      '--context and --context-sha256 apply only with --skip-prepare';
    return opts;
  }
  if (opts.fidelityProbePath || opts.fidelityProbeSha256) {
    if (!opts.fidelityProbePath || !opts.fidelityProbeSha256) {
      opts.error =
        '--fidelity-probe and --fidelity-probe-sha256 must be supplied together';
      return opts;
    }
    if (!SHA256_RE.test(opts.fidelityProbeSha256)) {
      opts.error =
        '--fidelity-probe-sha256 must be a 64-char lowercase hex digest';
      return opts;
    }
  }
  return opts;
}

function sha256ChunkedSingleLinkFile(filePath, label) {
  let fd;
  try {
    fd = openSync(
      filePath,
      fsConstants.O_RDONLY |
        fsConstants.O_NOFOLLOW |
        (fsConstants.O_NONBLOCK ?? 0),
    );
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`${label} must be a regular file`);
    }
    if (st.nlink !== 1) {
      throw new Error(`${label} must be single-link (nlink=${st.nlink})`);
    }
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let bytes = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      bytes += n;
      hash.update(buf.subarray(0, n));
    }
    return { sha256: hash.digest('hex'), bytes };
  } catch (error) {
    if (error.code === 'ELOOP') {
      throw new Error(`${label} must not be a symlink`);
    }
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function inspectRegularAsset(filePath, label) {
  if (!filePath) return { ok: false, reason: `${label}-missing`, bytes: 0 };
  const abs = resolve(filePath);
  let st;
  try {
    st = lstatSync(abs);
  } catch (error) {
    return {
      ok: false,
      reason: `${label}-unreadable:${error.code ?? 'ENOENT'}`,
      bytes: 0,
    };
  }
  if (st.isSymbolicLink()) {
    return { ok: false, reason: `${label}-symlink-refused`, bytes: 0 };
  }
  if (!st.isFile()) {
    return { ok: false, reason: `${label}-not-regular-file`, bytes: 0 };
  }
  if (st.nlink !== 1) {
    return {
      ok: false,
      reason: `${label}-hardlink-refused:${st.nlink}`,
      bytes: 0,
    };
  }
  if (st.size === 0) {
    return { ok: false, reason: `${label}-empty`, bytes: 0 };
  }
  return { ok: true, reason: null, path: realpathSync(abs), bytes: st.size };
}

/**
 * Resolves upstream URL, model identifier, and host-only API key from explicit
 * options, environment variables, or a mode-600 key file.
 */
export function resolveLocalModelCredentials({
  upstreamUrl = null,
  model = null,
  apiKeyFile = null,
  env = process.env,
  homeDir = null,
} = {}) {
  const resolvedUrl = (
    upstreamUrl ??
    env.REVIEW_OPENAI_BASE_URL ??
    env.OPENAI_BASE_URL ??
    ''
  ).trim();
  if (!resolvedUrl) {
    throw new Error(
      'upstream model URL is required (--upstream-url or REVIEW_OPENAI_BASE_URL)',
    );
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(resolvedUrl);
  } catch {
    throw new Error(`invalid upstream model URL: ${resolvedUrl}`);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(
      `upstream model URL must use http: or https: (got ${parsedUrl.protocol})`,
    );
  }

  const resolvedModel = (
    model ??
    env.QWEN_VERIFY_MODEL ??
    env.OPENAI_MODEL ??
    ''
  ).trim();
  if (!resolvedModel || !MODEL_ID_RE.test(resolvedModel)) {
    throw new Error(
      'valid model identifier is required (--model, QWEN_VERIFY_MODEL, or OPENAI_MODEL)',
    );
  }

  const envKey =
    typeof env.REVIEW_OPENAI_API_KEY === 'string'
      ? env.REVIEW_OPENAI_API_KEY.trim()
      : '';
  if (envKey) {
    return {
      upstreamUrl: resolvedUrl,
      model: resolvedModel,
      apiKey: envKey,
      apiKeySource: 'env:REVIEW_OPENAI_API_KEY',
    };
  }

  let resolvedHome = homeDir;
  if (resolvedHome === null) {
    try {
      resolvedHome = homedir();
    } catch {
      resolvedHome = '';
    }
  }
  const keyPath = resolve(
    apiKeyFile ??
      env.REVIEW_OPENAI_KEY_FILE ??
      join(resolvedHome, '.config', 'qwen-verify', 'review-openai-key'),
  );
  let fd;
  try {
    fd = openSync(
      keyPath,
      fsConstants.O_RDONLY |
        fsConstants.O_NOFOLLOW |
        (fsConstants.O_NONBLOCK ?? 0),
    );
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`model API key file is not a regular file: ${keyPath}`);
    }
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      throw new Error(
        `model API key file must be mode 0600 (not group/world readable): ${keyPath}`,
      );
    }
    const raw = readFileSync(fd, 'utf8');
    const firstLine = raw.split(/\r?\n/, 1)[0].trim();
    if (!firstLine) {
      throw new Error(`model API key file is empty: ${keyPath}`);
    }
    return {
      upstreamUrl: resolvedUrl,
      model: resolvedModel,
      apiKey: firstLine,
      apiKeySource: `file:${keyPath}`,
    };
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(
        `REVIEW_OPENAI_API_KEY is unset and key file does not exist: ${keyPath}`,
      );
    }
    if (error.code === 'ELOOP') {
      throw new Error(`model API key file must not be a symlink: ${keyPath}`);
    }
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function parsePrepareOutput(stdout) {
  const out = {
    contextPath: null,
    contextSha256: null,
    artifactsDir: null,
    execution: null,
  };
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const ctx = line.match(/^\s+context\s+(.+)$/);
    if (ctx) out.contextPath = ctx[1].trim();
    const sha = line.match(/^\s+context-sha256\s+([0-9a-f]{64})$/);
    if (sha) out.contextSha256 = sha[1];
    const art = line.match(/^\s+artifacts\s+(.+)$/);
    if (art) out.artifactsDir = art[1].trim();
    const exe = line.match(/^\s+execution\s+(\S+)/);
    if (exe) out.execution = exe[1].trim();
  }
  return out;
}

/**
 * Probes local host hardware capabilities, discovers default binaries and
 * golden assets, and checks readiness for a hardware-isolated microVM round.
 */
export function preflightLocalMicrovm({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  homeDir = null,
  kvmDevice = '/dev/kvm',
  profile = 'standard',
  preferredBackend = null,
  firecrackerBin = null,
  jailerBin = null,
  vfkitBin = null,
  kernelPath = null,
  rootfsPath = null,
  initramfsPath = null,
  manifestPath = null,
  vmmUid = null,
  vmmGid = null,
  standardBinDirs = null,
  assetSearchDirs = null,
  probeCapabilities = probeHostCapabilities,
} = {}) {
  if (!VALID_PREFLIGHT_PROFILES.includes(profile)) {
    throw new Error(
      `unsupported local microVM profile ${JSON.stringify(profile)} (expected ${VALID_PREFLIGHT_PROFILES.join(' | ')}; minimal images omit qwen CLI and are supported only by build-golden)`,
    );
  }
  const defaults = discoverLocalVmDefaults({
    platform,
    arch,
    env,
    homeDir,
    kvmDevice,
    profile,
    firecrackerBin,
    jailerBin,
    vfkitBin,
    kernelPath,
    rootfsPath,
    initramfsPath,
    manifestPath,
    vmmUid,
    vmmGid,
    standardBinDirs,
    assetSearchDirs,
  });

  const probe = probeCapabilities({
    platform,
    arch,
    kvmDevice,
    firecrackerBin: defaults.firecrackerBin,
    jailerBin: defaults.jailerBin,
    vmmUid: defaults.vmmUid,
    vmmGid: defaults.vmmGid,
    vfkitBin: defaults.vfkitBin,
  });

  const selection = selectBackend({
    executionClass: 'hardware-isolated',
    preferredBackend,
    platform,
    arch,
    kvmAvailable: probe.kvmAvailable,
    vfkitAvailable: probe.vfkitAvailable,
    seatbeltEnforcing: probe.seatbeltEnforcing,
    providerConfigured: false,
  });

  const missing = [];
  if (selection.error || !selection.backend) {
    missing.push(selection.error ?? 'no hardware-isolated backend available');
    if (platform === 'linux' && probe.firecracker?.reasons?.length > 0) {
      for (const r of probe.firecracker.reasons) {
        missing.push(`firecracker:${r}`);
      }
    }
    if (platform === 'darwin' && probe.vfkit?.reasons?.length > 0) {
      for (const r of probe.vfkit.reasons) {
        missing.push(`vfkit:${r}`);
      }
    }
  }

  const kernelCheck = inspectRegularAsset(defaults.kernelPath, 'kernel');
  if (!kernelCheck.ok) missing.push(kernelCheck.reason);

  const rootfsCheck = inspectRegularAsset(defaults.rootfsPath, 'rootfs');
  if (!rootfsCheck.ok) missing.push(rootfsCheck.reason);

  let initramfsCheck = { ok: true, reason: null, path: null, bytes: 0 };
  if (selection.backend === 'vfkit') {
    initramfsCheck = inspectRegularAsset(defaults.initramfsPath, 'initramfs');
    if (!initramfsCheck.ok) missing.push(initramfsCheck.reason);
  } else if (defaults.initramfsPath) {
    initramfsCheck = inspectRegularAsset(defaults.initramfsPath, 'initramfs');
  }

  if (defaults.manifestError) {
    missing.push(defaults.manifestError);
  } else if (defaults.manifestPath) {
    if (defaults.manifestProfile !== null) {
      if (!profileSatisfies(defaults.manifestProfile, profile)) {
        missing.push(
          `manifest-profile-mismatch:${defaults.manifestProfile}!=${profile}`,
        );
      }
    } else if (profile !== 'standard') {
      missing.push(`manifest-profile-missing:${profile}`);
    }
  } else if (profile !== 'standard') {
    missing.push(`manifest-required:${profile}`);
  }

  return {
    ready: missing.length === 0 && selection.backend !== null,
    backend: selection.backend,
    platform,
    arch,
    profile,
    missing,
    defaults,
    probe,
    assets: {
      kernelPath: kernelCheck.ok ? kernelCheck.path : defaults.kernelPath,
      kernelBytes: kernelCheck.bytes,
      rootfsPath: rootfsCheck.ok ? rootfsCheck.path : defaults.rootfsPath,
      rootfsBytes: rootfsCheck.bytes,
      initramfsPath: initramfsCheck.ok
        ? initramfsCheck.path
        : defaults.initramfsPath,
      manifestPath: defaults.manifestPath,
      manifestProfile: defaults.manifestProfile,
      expectedRootfsSha256: defaults.expectedRootfsSha256,
    },
  };
}

function defaultRunCommand(cmd, args, options = {}) {
  return spawnSync(cmd, args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    ...options,
  });
}

function isSameOrInside(parentReal, candidatePath) {
  const abs = resolve(candidatePath);
  let cursor = abs;
  const suffix = [];
  while (!existsSync(cursor)) {
    const next = dirname(cursor);
    if (next === cursor) break;
    suffix.unshift(
      cursor.slice(next.endsWith(sep) ? next.length : next.length + 1),
    );
    cursor = next;
  }
  const canonical =
    suffix.length === 0
      ? canonicalizePreservingLeaf(abs)
      : join(realpathSync(cursor), ...suffix);
  const prefix = parentReal.endsWith(sep) ? parentReal : parentReal + sep;
  return (
    abs === parentReal ||
    abs.startsWith(prefix) ||
    canonical === parentReal ||
    canonical.startsWith(prefix)
  );
}

function stripModelKeyEnv(env) {
  const clean = { ...env };
  delete clean.REVIEW_OPENAI_API_KEY;
  delete clean.OPENAI_API_KEY;
  return clean;
}

function formatTimestamp(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-` +
    `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
  );
}

/**
 * Runs a complete local hardware-isolated `/verify-pr` round:
 * preflight -> prepare (--execution microvm) -> guard start ->
 * runHardwareRound (+ verify-pr-check) -> guard compare.
 */
export async function runLocalMicrovmRound({
  pr,
  repo,
  prClone,
  model = null,
  upstreamUrl = null,
  apiKeyFile = null,
  outDir = null,
  jailBaseDir = null,
  skipPrepare = false,
  contextPath = null,
  contextSha256 = null,
  fidelityProbePath = null,
  fidelityProbeSha256 = null,
  skipGuard = false,
  previousReportPath = null,
  localOwner = false,
  sponsored = false,
  profile = 'standard',
  preferredBackend = null,
  kernelPath = null,
  rootfsPath = null,
  initramfsPath = null,
  manifestPath = null,
  firecrackerBin = null,
  jailerBin = null,
  vfkitBin = null,
  vmmUid = null,
  vmmGid = null,
  cpus = DEFAULT_CPUS,
  memMib = null,
  workloadTimeout = DEFAULT_WORKLOAD_TIMEOUT_SEC,
  maxRequests = DEFAULT_MAX_REQUESTS,
  enableDepGateway = false,
  depNpmMirror = null,
  depMavenMirror = null,
  depAllowedHosts = [],
  depGatewayOptions = null,
  env = process.env,
  homeDir = null,
  platform = process.platform,
  arch = process.arch,
  kvmDevice = '/dev/kvm',
  standardBinDirs = null,
  assetSearchDirs = null,
  runCommand = defaultRunCommand,
  probeCapabilities = probeHostCapabilities,
  runRound = runHardwareRound,
  launchBackend = null,
  verifyLivePid = true,
  applyChown = null,
} = {}) {
  const startedAt = Date.now();
  const errors = [];

  if (!VALID_PROFILES.includes(profile)) {
    return {
      ok: false,
      stage: 'validate',
      errors: [
        `invalid --profile ${JSON.stringify(profile)} (expected ${VALID_PROFILES.join(' | ')})`,
      ],
      elapsedMs: Date.now() - startedAt,
    };
  }

  // 1. Validate PR clone and model credentials before any side effects.
  const absClone = resolve(prClone);
  if (!existsSync(absClone) || !lstatSync(absClone).isDirectory()) {
    return {
      ok: false,
      stage: 'validate',
      errors: [`prClone does not exist or is not a directory: ${absClone}`],
      elapsedMs: Date.now() - startedAt,
    };
  }
  const realClone = realpathSync(absClone);

  let creds;
  try {
    creds = resolveLocalModelCredentials({
      upstreamUrl,
      model,
      apiKeyFile,
      env,
      homeDir,
    });
  } catch (error) {
    return {
      ok: false,
      stage: 'credentials',
      errors: [error.message],
      elapsedMs: Date.now() - startedAt,
    };
  }

  let previousReport = null;
  if (previousReportPath) {
    const prevAbs = resolve(previousReportPath);
    if (isSameOrInside(realClone, prevAbs)) {
      return {
        ok: false,
        stage: 'validate',
        errors: [
          `--previous-report must reside outside --pr-clone (got ${prevAbs})`,
        ],
        elapsedMs: Date.now() - startedAt,
      };
    }
    let prevFd;
    try {
      prevFd = openSync(
        prevAbs,
        fsConstants.O_RDONLY |
          fsConstants.O_NOFOLLOW |
          (fsConstants.O_NONBLOCK ?? 0),
      );
      const prevStat = fstatSync(prevFd);
      if (!prevStat.isFile()) {
        throw new Error('must be a regular file');
      }
      if (prevStat.size > 4 * 1024 * 1024) {
        throw new Error('exceeds 4 MiB safety limit');
      }
      previousReport = readFileSync(prevFd, 'utf8');
    } catch (error) {
      return {
        ok: false,
        stage: 'validate',
        errors: [`could not read --previous-report: ${error.message}`],
        elapsedMs: Date.now() - startedAt,
      };
    } finally {
      if (prevFd !== undefined) closeSync(prevFd);
    }
  }

  const runPreflightAndPin = (targetProfile) => {
    const pf = preflightLocalMicrovm({
      platform,
      arch,
      env,
      homeDir,
      kvmDevice,
      profile: targetProfile,
      preferredBackend,
      firecrackerBin,
      jailerBin,
      vfkitBin,
      kernelPath,
      rootfsPath,
      initramfsPath,
      manifestPath,
      vmmUid,
      vmmGid,
      standardBinDirs,
      assetSearchDirs,
      probeCapabilities,
    });
    if (!pf.ready) {
      return {
        preflight: pf,
        failure: {
          ok: false,
          stage: 'preflight',
          profile: targetProfile,
          backend: pf.backend,
          preflight: pf,
          errors: [
            `local microVM host is not ready for profile ${targetProfile} (refusing silent downgrade): ${pf.missing.join('; ')}`,
          ],
          elapsedMs: Date.now() - startedAt,
        },
      };
    }
    if (pf.assets.expectedRootfsSha256) {
      try {
        const actualRootfs = sha256ChunkedSingleLinkFile(
          pf.assets.rootfsPath,
          'rootfs',
        );
        if (actualRootfs.sha256 !== pf.assets.expectedRootfsSha256) {
          return {
            preflight: pf,
            failure: {
              ok: false,
              stage: 'preflight',
              profile: targetProfile,
              backend: pf.backend,
              errors: [
                `golden rootfs SHA-256 mismatch against manifest: got ${actualRootfs.sha256}, expected ${pf.assets.expectedRootfsSha256}`,
              ],
              elapsedMs: Date.now() - startedAt,
            },
          };
        }
      } catch (error) {
        return {
          preflight: pf,
          failure: {
            ok: false,
            stage: 'preflight',
            profile: targetProfile,
            backend: pf.backend,
            errors: [`failed to hash golden rootfs: ${error.message}`],
            elapsedMs: Date.now() - startedAt,
          },
        };
      }
    }
    return { preflight: pf, failure: null };
  };

  // 2. Host preflight before prepare (never silently downgrades).
  // For --profile auto, verify profile-independent hardware backend readiness
  // before allocating run directories or invoking prepare; profile-specific
  // rootfs/manifest checks run after the merge-base diff resolves the profile.
  let resolvedProfile = profile;
  let profileSelection = null;
  let preflight = null;
  if (profile !== 'auto') {
    const check = runPreflightAndPin(profile);
    if (check.failure) return check.failure;
    preflight = check.preflight;
  } else {
    const baseDefaults = discoverLocalVmDefaults({
      platform,
      arch,
      env,
      homeDir,
      kvmDevice,
      profile: 'standard',
      firecrackerBin,
      jailerBin,
      vfkitBin,
      kernelPath,
      rootfsPath,
      initramfsPath,
      manifestPath,
      vmmUid,
      vmmGid,
      standardBinDirs,
      assetSearchDirs,
    });
    const capProbe = probeCapabilities({
      platform,
      arch,
      kvmDevice,
      firecrackerBin: baseDefaults.firecrackerBin,
      jailerBin: baseDefaults.jailerBin,
      vmmUid: baseDefaults.vmmUid,
      vmmGid: baseDefaults.vmmGid,
      vfkitBin: baseDefaults.vfkitBin,
    });
    const capSelection = selectBackend({
      executionClass: 'hardware-isolated',
      preferredBackend,
      platform,
      arch,
      kvmAvailable: capProbe.kvmAvailable,
      vfkitAvailable: capProbe.vfkitAvailable,
      seatbeltEnforcing: capProbe.seatbeltEnforcing,
      providerConfigured: false,
    });
    if (capSelection.error || !capSelection.backend) {
      const capMissing = [
        capSelection.error ?? 'no hardware-isolated backend available',
      ];
      if (platform === 'linux' && capProbe.firecracker?.reasons?.length > 0) {
        for (const r of capProbe.firecracker.reasons) {
          capMissing.push(`firecracker:${r}`);
        }
      }
      if (platform === 'darwin' && capProbe.vfkit?.reasons?.length > 0) {
        for (const r of capProbe.vfkit.reasons) {
          capMissing.push(`vfkit:${r}`);
        }
      }
      return {
        ok: false,
        stage: 'preflight',
        profile: 'auto',
        backend: null,
        errors: [
          `local microVM host is not ready (refusing silent downgrade): ${capMissing.join('; ')}`,
        ],
        elapsedMs: Date.now() - startedAt,
      };
    }
  }

  // 3. Allocate private host directories outside the PR clone.
  let resolvedHome = homeDir;
  if (resolvedHome === null) {
    try {
      resolvedHome = homedir();
    } catch {
      resolvedHome = tmpdir();
    }
  }
  const randSuffix = randomBytes(3).toString('hex');
  const runId = `p${pr}-${randSuffix}`.slice(0, 32);
  const runRoot = resolve(
    outDir ??
      join(
        resolvedHome,
        '.cache',
        'qwen-verify',
        `microvm-pr${pr}-${formatTimestamp()}-${randSuffix}`,
      ),
  );
  if (isSameOrInside(realClone, runRoot)) {
    return {
      ok: false,
      stage: 'validate',
      errors: [
        `--out-dir must reside outside --pr-clone (got ${runRoot} inside ${realClone})`,
      ],
      elapsedMs: Date.now() - startedAt,
    };
  }
  // On macOS, honor redirected/sandboxed TMPDIR when its canonicalized 4-port
  // socket path fits within macOS's 103-byte sun_path budget; otherwise fall
  // back to the shorter /tmp/qc-vm so long /var/folders/... paths never fail.
  let defaultJailBase = '/tmp/qc-vm-jail';
  if (platform === 'darwin') {
    const rawTmp =
      typeof env.TMPDIR === 'string' && env.TMPDIR.trim() !== ''
        ? env.TMPDIR.trim()
        : tmpdir();
    const absTmp = resolve(rawTmp);
    let realTmp = absTmp;
    try {
      realTmp = realpathSync(absTmp);
    } catch {
      realTmp = canonicalizePreservingLeaf(absTmp);
    }
    const rawCandidate = join(realTmp, 'qc-vm');
    let tmpCandidate = rawCandidate;
    try {
      tmpCandidate = realpathSync(rawCandidate);
    } catch {
      // Keep rawCandidate when <TMPDIR>/qc-vm does not exist yet.
    }
    const sampleSock = join(tmpCandidate, runId, 's', 'mp.sock');
    defaultJailBase = validateSocketPathLength(sampleSock, 'darwin').ok
      ? tmpCandidate
      : existsSync('/tmp')
        ? '/tmp/qc-vm'
        : tmpCandidate;
  }
  const resolvedJailBase = resolve(
    jailBaseDir ?? env.QWEN_VERIFY_JAIL_BASE_DIR ?? defaultJailBase,
  );
  if (isSameOrInside(realClone, resolvedJailBase)) {
    return {
      ok: false,
      stage: 'validate',
      errors: [
        `--jail-base-dir must reside outside --pr-clone (got ${resolvedJailBase} inside ${realClone})`,
      ],
      elapsedMs: Date.now() - startedAt,
    };
  }
  mkdirSync(runRoot, { recursive: true, mode: 0o700 });
  chmodSync(runRoot, 0o700);
  const realRunRoot = realpathSync(runRoot);
  const hostToolEnv = stripModelKeyEnv(env);

  const contextDir = join(realRunRoot, 'context');
  const launcherDir = join(realRunRoot, 'launcher');
  const vaultDir = join(realRunRoot, 'vault');
  const guardDir = join(realRunRoot, 'guard');
  for (const dir of [contextDir, launcherDir, vaultDir, guardDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }

  // 4. Host prepare (--execution microvm) or validate pre-prepared host context.
  let activeContextPath;
  let activeContextSha256;
  if (skipPrepare) {
    activeContextPath = resolve(contextPath);
    if (isSameOrInside(realClone, activeContextPath)) {
      return {
        ok: false,
        stage: 'prepare',
        errors: [
          `--context must reside outside --pr-clone (got ${activeContextPath} inside ${realClone})`,
        ],
        elapsedMs: Date.now() - startedAt,
      };
    }
    let actualCtx;
    try {
      actualCtx = sha256ChunkedSingleLinkFile(activeContextPath, 'context');
    } catch (error) {
      return {
        ok: false,
        stage: 'prepare',
        errors: [`failed to verify --context: ${error.message}`],
        elapsedMs: Date.now() - startedAt,
      };
    }
    if (actualCtx.sha256 !== contextSha256) {
      return {
        ok: false,
        stage: 'prepare',
        errors: [
          `--context SHA-256 mismatch: got ${actualCtx.sha256}, expected ${contextSha256}`,
        ],
        elapsedMs: Date.now() - startedAt,
      };
    }
    activeContextSha256 = contextSha256;
  } else {
    const outContextPath = join(contextDir, `pr${pr}.json`);
    const prepArgs = [
      PREPARE_SCRIPT,
      String(pr),
      '--repo',
      repo,
      '--execution',
      'microvm',
      '--context-out',
      outContextPath,
      ...(localOwner ? ['--local-owner'] : []),
      ...(sponsored ? ['--sponsored'] : []),
    ];
    const prepRes = runCommand(process.execPath, prepArgs, {
      cwd: realClone,
      env: hostToolEnv,
      timeout: 120_000,
    });
    if (prepRes.error || prepRes.status !== 0) {
      return {
        ok: false,
        stage: 'prepare',
        errors: [
          `verify-pr-prepare failed (exit ${prepRes.status ?? 'error'}): ${(prepRes.stderr || prepRes.stdout || prepRes.error?.message || '').trim()}`,
        ],
        elapsedMs: Date.now() - startedAt,
      };
    }
    const parsedPrep = parsePrepareOutput(prepRes.stdout);
    if (!parsedPrep.contextPath || !parsedPrep.contextSha256) {
      return {
        ok: false,
        stage: 'prepare',
        errors: [
          'verify-pr-prepare did not print context and context-sha256 lines',
        ],
        elapsedMs: Date.now() - startedAt,
      };
    }
    activeContextPath = resolve(parsedPrep.contextPath);
    activeContextSha256 = parsedPrep.contextSha256;
  }

  let snapshot;
  try {
    snapshot = JSON.parse(readFileSync(activeContextPath, 'utf8'));
  } catch (error) {
    return {
      ok: false,
      stage: 'prepare',
      errors: [`could not parse context snapshot JSON: ${error.message}`],
      elapsedMs: Date.now() - startedAt,
    };
  }
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return {
      ok: false,
      stage: 'prepare',
      errors: ['context snapshot must be a JSON object'],
      elapsedMs: Date.now() - startedAt,
    };
  }
  if (
    typeof snapshot.baseRefOid !== 'string' ||
    typeof snapshot.headRefOid !== 'string' ||
    !OID_RE.test(snapshot.baseRefOid) ||
    !OID_RE.test(snapshot.headRefOid)
  ) {
    return {
      ok: false,
      stage: 'prepare',
      errors: [
        'context snapshot missing valid 40-hex baseRefOid or headRefOid',
      ],
      elapsedMs: Date.now() - startedAt,
    };
  }
  if (snapshot.executionApproval) {
    return {
      ok: false,
      stage: 'prepare',
      errors: [
        'context snapshot contains executionApproval, which contradicts microvm mode; re-run prepare with --execution microvm',
      ],
      elapsedMs: Date.now() - startedAt,
    };
  }

  if (profile === 'auto') {
    const safeGitArgs = [
      '-c',
      'core.pager=cat',
      '-c',
      'diff.relative=false',
      ...GIT_HARDENING,
    ];
    const safeGitEnv = { ...hostToolEnv, ...GIT_SAFE_ENV_OVERRIDES };
    const envGraftFile =
      typeof safeGitEnv.GIT_GRAFT_FILE === 'string' &&
      safeGitEnv.GIT_GRAFT_FILE.trim() !== ''
        ? resolve(realClone, safeGitEnv.GIT_GRAFT_FILE.trim())
        : null;
    delete safeGitEnv.GIT_GRAFT_FILE;

    const promisorErr = promisorLazyFetchHardeningError(realClone, {
      env: safeGitEnv,
    });
    if (promisorErr) {
      return {
        ok: false,
        stage: 'profile-select',
        errors: [promisorErr],
        elapsedMs: Date.now() - startedAt,
      };
    }

    const gitDirRes = runCommand(
      'git',
      [...safeGitArgs, 'rev-parse', '--git-dir', '--git-common-dir'],
      { cwd: realClone, env: safeGitEnv, timeout: 30_000 },
    );
    if (gitDirRes.error || gitDirRes.status !== 0) {
      return {
        ok: false,
        stage: 'profile-select',
        errors: [
          `failed to resolve git metadata dir for --profile auto (exit ${gitDirRes.status ?? 'error'}): ${(gitDirRes.stderr || gitDirRes.error?.message || '').trim()}`,
        ],
        elapsedMs: Date.now() - startedAt,
      };
    }
    const graftCandidates = new Set();
    if (envGraftFile) graftCandidates.add(envGraftFile);
    for (const rawDir of String(gitDirRes.stdout ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)) {
      graftCandidates.add(join(resolve(realClone, rawDir), 'info', 'grafts'));
    }
    for (const graftPath of graftCandidates) {
      let graftSt;
      try {
        graftSt = lstatSync(graftPath);
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        return {
          ok: false,
          stage: 'profile-select',
          errors: [
            `failed to inspect git graft file ${graftPath}: ${error.message}`,
          ],
          elapsedMs: Date.now() - startedAt,
        };
      }
      if (graftSt.isSymbolicLink() || !graftSt.isFile()) {
        return {
          ok: false,
          stage: 'profile-select',
          errors: [
            `refusing non-regular or symlinked git graft file at ${graftPath}`,
          ],
          elapsedMs: Date.now() - startedAt,
        };
      }
      if (graftSt.size > 4 * 1024 * 1024) {
        return {
          ok: false,
          stage: 'profile-select',
          errors: [`refusing oversized git graft file at ${graftPath}`],
          elapsedMs: Date.now() - startedAt,
        };
      }
      let graftText;
      try {
        graftText = readFileSync(graftPath, 'utf8');
      } catch (error) {
        return {
          ok: false,
          stage: 'profile-select',
          errors: [
            `failed to read git graft file ${graftPath}: ${error.message}`,
          ],
          elapsedMs: Date.now() - startedAt,
        };
      }
      const hasActiveGraft = graftText
        .split(/\r?\n/)
        .some((line) => line.trim() !== '' && !line.trim().startsWith('#'));
      if (hasActiveGraft) {
        return {
          ok: false,
          stage: 'profile-select',
          errors: [
            `refusing repository with active git grafts at ${graftPath}: grafts can forge merge-base for --profile auto`,
          ],
          elapsedMs: Date.now() - startedAt,
        };
      }
    }

    const mbRes = runCommand(
      'git',
      [...safeGitArgs, 'merge-base', snapshot.baseRefOid, snapshot.headRefOid],
      { cwd: realClone, env: safeGitEnv, timeout: 30_000 },
    );
    const mergeBase = String(mbRes.stdout ?? '').trim();
    if (mbRes.error || mbRes.status !== 0 || !OID_RE.test(mergeBase)) {
      return {
        ok: false,
        stage: 'profile-select',
        errors: [
          `failed to compute merge-base for --profile auto (exit ${mbRes.status ?? 'error'}): ${(mbRes.stderr || mbRes.error?.message || '').trim()}`,
        ],
        elapsedMs: Date.now() - startedAt,
      };
    }
    const diffRes = runCommand(
      'git',
      [
        ...safeGitArgs,
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--ignore-submodules=none',
        '--name-only',
        '-z',
        '--no-renames',
        mergeBase,
        snapshot.headRefOid,
        '--',
      ],
      { cwd: realClone, env: safeGitEnv, timeout: 30_000 },
    );
    if (diffRes.error || diffRes.status !== 0) {
      return {
        ok: false,
        stage: 'profile-select',
        errors: [
          `failed to inspect PR diff for --profile auto (exit ${diffRes.status ?? 'error'}): ${(diffRes.stderr || diffRes.error?.message || '').trim()}`,
        ],
        elapsedMs: Date.now() - startedAt,
      };
    }
    const changedFiles = String(diffRes.stdout ?? '')
      .split('\0')
      .filter((entry) => entry.length > 0);
    profileSelection = {
      ...selectProfileForChangedFiles(changedFiles),
      mergeBase,
    };
    resolvedProfile = profileSelection.profile;
    const check = runPreflightAndPin(resolvedProfile);
    if (check.failure) {
      return { ...check.failure, profileSelection };
    }
    preflight = check.preflight;
  }

  const effectiveMemMib =
    memMib ??
    (Object.hasOwn(PROFILE_DEFAULT_MEM_MIB, resolvedProfile)
      ? PROFILE_DEFAULT_MEM_MIB[resolvedProfile]
      : DEFAULT_MEM_MIB);

  const executionClass =
    snapshot.trustClassification?.executionClass ?? 'hardware-isolated';
  const backendChoice = selectBackend({
    executionClass,
    preferredBackend: preflight.backend,
    platform,
    arch,
    kvmAvailable: preflight.probe.kvmAvailable,
    vfkitAvailable: preflight.probe.vfkitAvailable,
    seatbeltEnforcing: preflight.probe.seatbeltEnforcing,
    providerConfigured: false,
  });
  if (backendChoice.error || !backendChoice.backend) {
    return {
      ok: false,
      stage: 'select-backend',
      errors: [backendChoice.error ?? 'backend selection failed'],
      elapsedMs: Date.now() - startedAt,
    };
  }

  // 5. Pre-publish guard start snapshot.
  const guardStartPath = join(guardDir, 'start.json');
  const guardNowPath = join(guardDir, 'now.json');
  if (!skipGuard) {
    const startGuard = runCommand(
      process.execPath,
      [
        GUARD_SCRIPT,
        '--pr',
        String(pr),
        '--repo',
        repo,
        '--snapshot',
        guardStartPath,
      ],
      { cwd: realClone, env: hostToolEnv, timeout: 120_000 },
    );
    if (startGuard.error || startGuard.status !== 0) {
      return {
        ok: false,
        stage: 'guard-start',
        errors: [
          `verify-pr-guard start snapshot failed (exit ${startGuard.status ?? 'error'}): ${(startGuard.stderr || startGuard.stdout || startGuard.error?.message || '').trim()}`,
        ],
        elapsedMs: Date.now() - startedAt,
      };
    }
  }

  // 6. Build launch plan with short socket paths and execute hardware round.
  mkdirSync(resolvedJailBase, { recursive: true, mode: 0o755 });
  const realJailBase = realpathSync(resolvedJailBase);

  const depEnabled = Boolean(
    enableDepGateway ||
      depGatewayOptions ||
      depNpmMirror ||
      depMavenMirror ||
      (Array.isArray(depAllowedHosts) && depAllowedHosts.length > 0),
  );

  let plan;
  let backendVersion;
  if (backendChoice.backend === 'firecracker') {
    const maxFsizeBytes = Math.max(
      MIN_FSIZE_BYTES,
      preflight.assets.rootfsBytes + FSIZE_HEADROOM_BYTES,
    );
    plan = buildFirecrackerLaunchPlan({
      runId,
      jailBaseDir: realJailBase,
      firecrackerBin:
        preflight.probe.firecracker?.firecrackerBin ??
        preflight.defaults.firecrackerBin,
      jailerBin:
        preflight.probe.firecracker?.jailerBin ?? preflight.defaults.jailerBin,
      vmmUid: preflight.defaults.vmmUid,
      vmmGid: preflight.defaults.vmmGid,
      cpus,
      memMib: effectiveMemMib,
      maxFsizeBytes,
      maxNoFile: 4096,
      guestCid: 3,
      vsockPort: 52,
      inputVsockPort: 53,
      modelVsockPort: 54,
      ...(depEnabled ? { depVsockPort: DEFAULT_DEP_VSOCK_PORT } : {}),
      bootArgs: `console=ttyS0 reboot=k panic=1 pci=off root=/dev/vda rw init=/opt/poc/init qwen.workload_timeout=${workloadTimeout}`,
    });
    backendVersion =
      preflight.probe.firecracker?.firecrackerVersion ?? 'firecracker';
  } else {
    const vfRunDir = join(realJailBase, runId);
    const vfSockDir = join(vfRunDir, 's');
    mkdirSync(vfSockDir, { recursive: true, mode: 0o700 });
    plan = buildVfkitLaunchPlan({
      runId,
      vfkitBin: preflight.probe.vfkit?.vfkitBin ?? preflight.defaults.vfkitBin,
      seatbeltProfile: join(vfRunDir, 'vfkit.sb'),
      pocDir: vfRunDir,
      socketDir: vfSockDir,
      kernelPath: join(vfRunDir, 'vmlinuz'),
      initramfsPath: join(vfRunDir, 'initramfs.img'),
      rootfsPath: join(vfRunDir, 'rootfs.ext4'),
      guestLogPath: join(vfRunDir, 'guest.log'),
      pidFile: join(vfRunDir, 'vfkit.pid'),
      homeDir: vfRunDir,
      tmpDir: vfRunDir,
      cpus,
      memMib: effectiveMemMib,
      vsockPort: 52,
      inputVsockPort: 53,
      modelVsockPort: 54,
      ...(depEnabled ? { depVsockPort: DEFAULT_DEP_VSOCK_PORT } : {}),
      cmdline: `console=hvc0 root=/dev/vda rw init=/opt/poc/init reboot=k panic=1 qwen.workload_timeout=${workloadTimeout}`,
    });
    backendVersion = preflight.probe.vfkit?.vfkitVersion ?? 'vfkit';
  }

  let resolvedDepGateway = null;
  if (depEnabled) {
    const mirrors = {
      ...(depGatewayOptions?.mirrors ?? DEFAULT_ALLOWED_MIRRORS),
    };
    const applyMirrorOverride = (flag, key, rawUrl) => {
      let parsed;
      try {
        parsed = new URL(rawUrl);
      } catch {
        return `invalid ${flag} URL`;
      }
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
        return `${flag} must be an https:// URL without embedded credentials`;
      }
      mirrors[key] = {
        baseUrl: rawUrl,
        allowedHosts: [parsed.hostname, ...depAllowedHosts],
      };
      return null;
    };
    if (depNpmMirror) {
      const err = applyMirrorOverride('--dep-npm-mirror', 'npm', depNpmMirror);
      if (err) {
        return {
          ok: false,
          stage: 'validate',
          errors: [err],
          elapsedMs: Date.now() - startedAt,
        };
      }
    }
    if (depMavenMirror) {
      const err = applyMirrorOverride(
        '--dep-maven-mirror',
        'maven',
        depMavenMirror,
      );
      if (err) {
        return {
          ok: false,
          stage: 'validate',
          errors: [err],
          elapsedMs: Date.now() - startedAt,
        };
      }
    }
    const profileDepBudget = Object.hasOwn(
      PROFILE_DEFAULT_DEP_BUDGETS,
      resolvedProfile,
    )
      ? PROFILE_DEFAULT_DEP_BUDGETS[resolvedProfile]
      : null;
    resolvedDepGateway = {
      ...(profileDepBudget ?? {}),
      ...(depGatewayOptions ?? {}),
      mirrors,
      allowedHosts: [
        ...(depGatewayOptions?.allowedHosts ?? []),
        ...depAllowedHosts,
      ],
      ...(backendChoice.backend === 'firecracker'
        ? {
            vmmUid: preflight.defaults.vmmUid,
            vmmGid: preflight.defaults.vmmGid,
          }
        : {}),
    };
  }

  const effectiveApplyChown =
    applyChown !== null
      ? applyChown
      : backendChoice.backend === 'firecracker' &&
        typeof process.getuid === 'function' &&
        process.getuid() === 0;

  const roundResult = await runRound({
    contextPath: activeContextPath,
    contextSha256: activeContextSha256,
    reviewThreadsPath: defaultReviewThreadsPathForContext(
      activeContextPath,
      snapshot,
    ),
    // R18-7: a transform round can only certify with a host-held probe, so the
    // local microVM flow must forward the pair exactly like the bwrap host.
    fidelityProbePath,
    fidelityProbeSha256,
    launcherDir,
    vaultDir,
    approvedRoots: [realRunRoot, realJailBase],
    backendVersion,
    platform: `${platform}-${arch}`,
    sourceKernelPath: preflight.assets.kernelPath,
    sourceRootfsPath: preflight.assets.rootfsPath,
    ...(backendChoice.backend === 'vfkit'
      ? { sourceInitramfsPath: preflight.assets.initramfsPath }
      : {}),
    stageAssets: true,
    applyChown: effectiveApplyChown,
    plan,
    runChecker: true,
    verifyLivePid,
    roundInput: {
      repoDir: realClone,
      baseRefOid: snapshot.baseRefOid,
      headRefOid: snapshot.headRefOid,
      includePrContext: true,
      ...(previousReport !== null ? { previousReport } : {}),
    },
    modelProxy: {
      baseUrl: creds.upstreamUrl,
      apiKey: creds.apiKey,
      model: creds.model,
      maxRequests,
      ...(backendChoice.backend === 'firecracker'
        ? {
            vmmUid: preflight.defaults.vmmUid,
            vmmGid: preflight.defaults.vmmGid,
          }
        : {}),
    },
    ...(resolvedDepGateway ? { depGateway: resolvedDepGateway } : {}),
    collectorOptions: {
      acceptDeadlineMs: Math.max(120_000, (workloadTimeout + 120) * 1000),
      readDeadlineMs: 60_000,
    },
    ...(launchBackend ? { launchBackend } : {}),
  });

  if (!roundResult.ok) {
    for (const err of roundResult.errors ?? ['hardware round failed']) {
      errors.push(err);
    }
  }

  // 7. Pre-publish guard end snapshot & compare.
  let guardStatus = 'skipped';
  let guardOutput = '';
  if (!skipGuard) {
    const endSnap = runCommand(
      process.execPath,
      [
        GUARD_SCRIPT,
        '--pr',
        String(pr),
        '--repo',
        repo,
        '--snapshot',
        guardNowPath,
      ],
      { cwd: realClone, env: hostToolEnv, timeout: 120_000 },
    );
    if (endSnap.error || endSnap.status !== 0) {
      guardStatus = 'dirty';
      guardOutput = (
        endSnap.stderr ||
        endSnap.stdout ||
        endSnap.error?.message ||
        ''
      ).trim();
      errors.push(`verify-pr-guard end snapshot failed: ${guardOutput}`);
    } else {
      const cmp = runCommand(
        process.execPath,
        [
          GUARD_SCRIPT,
          '--compare',
          '--start',
          guardStartPath,
          '--now',
          guardNowPath,
        ],
        { cwd: realClone, env: hostToolEnv, timeout: 30_000 },
      );
      guardOutput = (cmp.stdout || cmp.stderr || '').trim();
      if (cmp.error || cmp.status !== 0) {
        guardStatus = 'dirty';
        errors.push(
          `verify-pr-guard reported PR activity during round: ${guardOutput}`,
        );
      } else {
        guardStatus = 'clean';
      }
    }
  }

  const verdictPath = join(vaultDir, 'verdict.txt');
  const reportPath = join(vaultDir, 'report.md');
  const commentPath = join(vaultDir, 'comment.md');
  const verdict = existsSync(verdictPath)
    ? readFileSync(verdictPath, 'utf8').trim()
    : null;

  const ok =
    roundResult.ok === true &&
    (guardStatus === 'clean' || guardStatus === 'skipped');

  return {
    ok,
    stage: ok ? 'complete' : roundResult.ok ? 'guard-compare' : 'round',
    runId,
    profile: resolvedProfile,
    ...(profileSelection ? { profileSelection } : {}),
    backend: backendChoice.backend,
    executionClass,
    prTrust: snapshot.trustClassification?.prTrust ?? null,
    verdict,
    runRoot: realRunRoot,
    vaultDir,
    reportPath: existsSync(reportPath) ? reportPath : null,
    commentPath: existsSync(commentPath) ? commentPath : null,
    boundaryPath: roundResult.boundaryPath ?? null,
    executionRecordPath: roundResult.executionRecordPath ?? null,
    executionRecordSha256: roundResult.executionRecordSha256 ?? null,
    contextPath: activeContextPath,
    contextSha256: activeContextSha256,
    outputStatus: roundResult.outputStatus ?? null,
    teardownStatus: roundResult.teardownStatus ?? null,
    checkExitCode: roundResult.checkExitCode ?? null,
    checkStdout: roundResult.checkStdout ?? '',
    sourceRootfsUnchanged: roundResult.sourceRootfsUnchanged ?? null,
    modelProxyStats: roundResult.modelProxyStats ?? null,
    depGatewayStats: roundResult.depGatewayStats ?? null,
    depGatewayBudgetExceeded:
      (roundResult.depGatewayStats?.rejectedBudget ?? 0) > 0,
    inputServerStats: roundResult.inputServerStats ?? null,
    guardStatus,
    guardOutput,
    errors,
    elapsedMs: Date.now() - startedAt,
  };
}

async function main(argv) {
  const opts = parseLocalCliArgs(argv);
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (opts.error) {
    process.stderr.write(`verify-pr vm-local: ${opts.error}\n`);
    return 2;
  }
  if (opts.preflight) {
    try {
      const result = preflightLocalMicrovm({
        profile: opts.profile,
        preferredBackend: opts.preferredBackend,
        firecrackerBin: opts.firecrackerBin,
        jailerBin: opts.jailerBin,
        vfkitBin: opts.vfkitBin,
        kernelPath: opts.kernelPath,
        rootfsPath: opts.rootfsPath,
        initramfsPath: opts.initramfsPath,
        manifestPath: opts.manifestPath,
        vmmUid: opts.vmmUid,
        vmmGid: opts.vmmGid,
      });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return result.ready ? 0 : 1;
    } catch (error) {
      process.stderr.write(`verify-pr vm-local preflight: ${error.message}\n`);
      return 1;
    }
  }

  try {
    const result = await runLocalMicrovmRound({
      pr: opts.pr,
      repo: opts.repo,
      prClone: opts.prClone,
      model: opts.model,
      upstreamUrl: opts.upstreamUrl,
      apiKeyFile: opts.apiKeyFile,
      outDir: opts.outDir,
      jailBaseDir: opts.jailBaseDir,
      skipPrepare: opts.skipPrepare,
      contextPath: opts.contextPath,
      contextSha256: opts.contextSha256,
      fidelityProbePath: opts.fidelityProbePath,
      fidelityProbeSha256: opts.fidelityProbeSha256,
      skipGuard: opts.skipGuard,
      previousReportPath: opts.previousReportPath,
      localOwner: opts.localOwner,
      sponsored: opts.sponsored,
      profile: opts.profile,
      preferredBackend: opts.preferredBackend,
      kernelPath: opts.kernelPath,
      rootfsPath: opts.rootfsPath,
      initramfsPath: opts.initramfsPath,
      manifestPath: opts.manifestPath,
      firecrackerBin: opts.firecrackerBin,
      jailerBin: opts.jailerBin,
      vfkitBin: opts.vfkitBin,
      vmmUid: opts.vmmUid,
      vmmGid: opts.vmmGid,
      cpus: opts.cpus,
      memMib: opts.memMib,
      workloadTimeout: opts.workloadTimeout,
      maxRequests: opts.maxRequests,
      enableDepGateway: opts.enableDepGateway,
      depNpmMirror: opts.depNpmMirror,
      depMavenMirror: opts.depMavenMirror,
      depAllowedHosts: opts.depAllowedHosts,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`verify-pr vm-local: ${error.message}\n`);
    return 1;
  }
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`verify-pr vm-local: ${error.message}\n`);
      process.exitCode = 1;
    },
  );
}
