#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Host-side capability probe, launch-plan builder, and lifecycle runner for
 * the lightweight Bubblewrap (`bwrap`) `/verify-pr` backend.
 *
 * Strictly scoped to `executionClass === "trusted-shared-kernel"` rounds
 * (`local-owner` or `collaborator` with zero mandatory escalations). Never
 * permits `hardware-isolated` PRs and never downgrades them silently.
 *
 * Design invariants (see `docs/design/2026-12-01-verify-pr-bwrap-backend.md`):
 *   - Minimal `--tmpfs /` rootfs with explicit `--ro-bind` of `/usr`,
 *     `/etc/ld.so.cache`, and opt-in `/opt/<name>` toolchains; never mounts
 *     `/` or host `$HOME`.
 *   - Synthesizes minimal `/etc/{passwd,group,hosts,nsswitch.conf}` via
 *     `--ro-bind-data <fd>` (zero exposure of host `/etc`).
 *   - Clears host environment via direct `spawn(..., { env: cleanEnv })`
 *     (compatible with `bwrap 0.4.0` which lacks `--clearenv`).
 *   - Loads a zero-dependency cBPF `--seccomp <fd>` filter blocking nested
 *     `CLONE_NEWUSER` (`unshare` / `clone`) while returning `ENOSYS` for
 *     `clone3` so glibc/libuv worker threads fall back cleanly to `clone`.
 *   - Certifies the round via D9 host-owned `execution-record.json` and
 *     post-teardown `boundary.json (mode: "bwrap")` rather than guest-forgeable
 *     container markers (`/.dockerenv` / `/run/.containerenv`).
 *
 * Usage:
 *   node scripts/verify-pr-bwrap-host.mjs --preflight [--bwrap-bin <path>] [--no-seccomp]
 *   node scripts/verify-pr-bwrap-host.mjs run --context <host-snapshot> --context-sha256 <64-hex> \
 *     --launcher-dir <dir> --artifact-dir <dir> --pr-clone <dir> \
 *     [--trusted-scripts <dir>] [--toolchain <host-dir>:<name> ...] \
 *     [--model-upstream <base-url> --model-key-file <host-path> [--model-max-requests <n>]] \
 *     [--timeout-sec <n>] [--max-nproc <n>] [--max-fsize-mb <n>] \
 *     [--bwrap-bin <path>] [--run-checker] -- <cmd> [args...]
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryPoint } from './lib/entry-point.js';
import {
  BWRAP_REQUIRED_NAMESPACES,
  checkTrustClassification,
  isFilesystemRoot,
  MAX_HOST_CONTEXT_BYTES,
} from './verify-pr-check.mjs';
import {
  createModelProxy,
  formatLocalBaseUrl,
  isTokenFileRevoked,
  normalizeBasePath,
} from './verify-pr-model-proxy.mjs';
import {
  buildSafeGitEnv,
  CREDENTIAL_ENV,
  CREDENTIAL_PATHS,
  GIT_HARDENING,
  gitStatusArgs,
  hasHostileInfoAttributes,
  hasHostileInfoExclude,
  localFilterOverrides,
  untrackedIgnoreSourceError,
  promisorLazyFetchHardeningError,
} from './verify-pr-prepare.mjs';
import { scanIgnoredCredentials } from './verify-pr-credential-scan.mjs';
import { validateSocketPathLength } from './verify-pr-vm-collector.mjs';
import {
  buildExecutionRecord,
  inspectPidState,
  isPathWithinApprovedRoots,
  reapOwnership,
  writeAtomicPrivate,
  writeExecutionRecordAndBoundary,
  writeOwnershipRecord,
} from './verify-pr-vm-lifecycle.mjs';
import { selectBackend } from './verify-pr-vm-runner.mjs';

const CHECK_SCRIPT = fileURLToPath(
  new URL('./verify-pr-check.mjs', import.meta.url),
);

const DEFAULT_BWRAP_BIN = '/usr/bin/bwrap';
const DEFAULT_PRLIMIT_BIN = '/usr/bin/prlimit';
export const DEFAULT_PYTHON3_BIN = '/usr/bin/python3';
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,31}$/;
const TOOLCHAIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_HOST_JSON_BYTES = 16 * 1024 * 1024;
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_SEC = 1800;
// RLIMIT_NPROC is accounted per real host UID across all sessions (even inside
// a user namespace), so a hardcoded cap breaks busy workstations; keep it
// opt-in via --max-nproc while always applying per-process --fsize.
const DEFAULT_MAX_NPROC = null;
const DEFAULT_MAX_FSIZE_BYTES = 4 * 1024 * 1024 * 1024;

// Linux classic BPF constants for seccomp-bpf (`struct sock_filter`).
const BPF_LD_W_ABS = 0x20;
const BPF_JMP_JEQ_K = 0x15;
const BPF_JMP_JSET_K = 0x45;
const BPF_RET_K = 0x06;
const SECCOMP_RET_ALLOW = 0x7fff0000;
const SECCOMP_RET_ERRNO = 0x00050000;
const ERRNO_EPERM = 1;
const ERRNO_ENOSYS = 38;
const CLONE_NEWUSER = 0x10000000;
const X32_SYSCALL_BIT = 0x40000000;

const SECCOMP_ARCH_TABLE = Object.freeze({
  x64: Object.freeze({
    auditArch: 0xc000003e, // AUDIT_ARCH_X86_64
    sysClone: 56,
    sysUnshare: 272,
    sysClone3: 435,
    rejectX32Bit: true,
  }),
  arm64: Object.freeze({
    auditArch: 0xc00000b7, // AUDIT_ARCH_AARCH64
    sysClone: 220,
    sysUnshare: 97,
    sysClone3: 435,
    rejectX32Bit: false,
  }),
});

const BWRAP_EXTRA_CREDENTIAL_ENV = Object.freeze([
  'REVIEW_OPENAI_API_KEY',
  'DASHSCOPE_API_KEY',
  'ANTHROPIC_API_KEY',
  'CI_BOT_PAT',
  'QWEN_CODE_BOT_TOKEN',
  'ACTIONS_RUNTIME_TOKEN',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
]);
const CREDENTIAL_ENV_SET = new Set([
  ...CREDENTIAL_ENV,
  ...BWRAP_EXTRA_CREDENTIAL_ENV,
]);
const ALLOWED_PROXY_ENV = new Set(['QWEN_VERIFY_PROXY_TOKEN']);
const SECRET_ENV_NAME_RE =
  /(?:^|_)(?:TOKEN|SECRET|API_KEY|PRIVATE_KEY|JWT|PASSWORD|PASS|PAT|CREDENTIAL|AUTH_SOCK|AUTH_CONFIG|COOKIE)(?:_|$)|_(?:AUTH|KEY)$|^(?:DATABASE|REDIS|MONGO|MONGODB|POSTGRES|MYSQL|PG)_(?:URL|URI)$|^(?:PGPASSWORD|MYSQL_PWD)$/i;
const CREDENTIAL_REL_BASES = Object.freeze([
  ...CREDENTIAL_PATHS.map(([rel]) => rel.replace(/^\/+|\/+$/g, '')),
  '.qwen',
]);

const HELP = `Usage:
  node scripts/verify-pr-bwrap-host.mjs --preflight [--bwrap-bin <path>] [--no-seccomp]
  node scripts/verify-pr-bwrap-host.mjs run --context <host-snapshot> --context-sha256 <64-hex> \\
    --launcher-dir <dir> --artifact-dir <dir> --pr-clone <dir> \\
    [--trusted-scripts <dir>] [--toolchain <host-dir>:<name> ...] \\
    [--model-upstream <base-url> --model-key-file <host-path> [--model-max-requests <n>]] \\
    [--timeout-sec <n>] [--max-nproc <n>] [--max-fsize-mb <n>] \\
    [--fidelity-probe <host-probe.json> --fidelity-probe-sha256 <64-hex>] \\
    [--bwrap-bin <path>] [--run-checker] -- <cmd> [args...]

Host-orchestrated Bubblewrap (bwrap) launcher for trusted-shared-kernel
/verify-pr rounds on Linux without Docker. Refuses hardware-isolated PRs.
`;

function sha256Json(value) {
  return createHash('sha256')
    .update(JSON.stringify(value), 'utf8')
    .digest('hex');
}

function withinPrefix(root, target) {
  return (
    target === root || target.startsWith(root.endsWith(sep) ? root : root + sep)
  );
}

function encodeSockFilter(instructions) {
  const buf = Buffer.alloc(instructions.length * 8);
  for (let i = 0; i < instructions.length; i += 1) {
    const [code, jt, jf, k] = instructions[i];
    const off = i * 8;
    buf.writeUInt16LE(code, off);
    buf.writeUInt8(jt, off + 2);
    buf.writeUInt8(jf, off + 3);
    buf.writeUInt32LE(k >>> 0, off + 4);
  }
  return buf;
}

/**
 * Builds a classic BPF (`struct sock_filter[]`) seccomp program that blocks
 * nested `CLONE_NEWUSER` via `unshare` or `clone` (`EPERM`), returns `ENOSYS`
 * for `clone3` so glibc/libuv threads fall back cleanly to `clone`, and allows
 * all other syscalls. Returns `null` on unsupported architectures.
 */
export function buildNestedUsernsSeccompBpf(arch = process.arch) {
  const spec = SECCOMP_ARCH_TABLE[arch];
  if (!spec) return null;
  const retEperm = SECCOMP_RET_ERRNO | ERRNO_EPERM;
  const retEnosys = SECCOMP_RET_ERRNO | ERRNO_ENOSYS;
  if (spec.rejectX32Bit) {
    return encodeSockFilter([
      // 0: load seccomp_data.arch (offset 4)
      [BPF_LD_W_ABS, 0, 0, 4],
      // 1: arch == expected ? goto 3 : goto 2
      [BPF_JMP_JEQ_K, 1, 0, spec.auditArch],
      // 2: mismatch -> EPERM
      [BPF_RET_K, 0, 0, retEperm],
      // 3: load seccomp_data.nr (offset 0)
      [BPF_LD_W_ABS, 0, 0, 0],
      // 4: reject x32 ABI syscalls (nr & __X32_SYSCALL_BIT) -> goto 12 (EPERM)
      [BPF_JMP_JSET_K, 7, 0, X32_SYSCALL_BIT],
      // 5: nr == clone3 ? goto 10 : goto 6
      [BPF_JMP_JEQ_K, 4, 0, spec.sysClone3],
      // 6: nr == unshare ? goto 8 : goto 7
      [BPF_JMP_JEQ_K, 1, 0, spec.sysUnshare],
      // 7: nr == clone ? goto 8 : goto 11
      [BPF_JMP_JEQ_K, 0, 3, spec.sysClone],
      // 8: load args[0] low 32 bits (offset 16) = flags
      [BPF_LD_W_ABS, 0, 0, 16],
      // 9: (flags & CLONE_NEWUSER) ? goto 12 : goto 11
      [BPF_JMP_JSET_K, 2, 1, CLONE_NEWUSER],
      // 10: clone3 -> ENOSYS (glibc/libuv fallback to clone)
      [BPF_RET_K, 0, 0, retEnosys],
      // 11: allow
      [BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW],
      // 12: x32 or CLONE_NEWUSER -> EPERM
      [BPF_RET_K, 0, 0, retEperm],
    ]);
  }
  return encodeSockFilter([
    // 0: load seccomp_data.arch (offset 4)
    [BPF_LD_W_ABS, 0, 0, 4],
    // 1: arch == expected ? goto 3 : goto 2
    [BPF_JMP_JEQ_K, 1, 0, spec.auditArch],
    // 2: mismatch -> EPERM
    [BPF_RET_K, 0, 0, retEperm],
    // 3: load seccomp_data.nr (offset 0)
    [BPF_LD_W_ABS, 0, 0, 0],
    // 4: nr == clone3 ? goto 9 : goto 5
    [BPF_JMP_JEQ_K, 4, 0, spec.sysClone3],
    // 5: nr == unshare ? goto 7 : goto 6
    [BPF_JMP_JEQ_K, 1, 0, spec.sysUnshare],
    // 6: nr == clone ? goto 7 : goto 10
    [BPF_JMP_JEQ_K, 0, 3, spec.sysClone],
    // 7: load args[0] low 32 bits (offset 16) = flags
    [BPF_LD_W_ABS, 0, 0, 16],
    // 8: (flags & CLONE_NEWUSER) ? goto 11 : goto 10
    [BPF_JMP_JSET_K, 2, 1, CLONE_NEWUSER],
    // 9: clone3 -> ENOSYS (glibc/libuv fallback to clone)
    [BPF_RET_K, 0, 0, retEnosys],
    // 10: allow
    [BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW],
    // 11: CLONE_NEWUSER -> EPERM
    [BPF_RET_K, 0, 0, retEperm],
  ]);
}

function validateExecutableRegularFile(filePath, label) {
  if (typeof filePath !== 'string' || !isAbsolute(filePath)) {
    return { ok: false, reason: `${label}-not-absolute` };
  }
  let st;
  try {
    st = lstatSync(filePath);
  } catch (error) {
    return { ok: false, reason: `${label}-missing:${error.code ?? 'ENOENT'}` };
  }
  if (st.isSymbolicLink()) {
    return { ok: false, reason: `${label}-symlink-refused` };
  }
  if (!st.isFile()) {
    return { ok: false, reason: `${label}-not-regular-file` };
  }
  if ((st.mode & 0o002) !== 0) {
    return { ok: false, reason: `${label}-world-writable` };
  }
  if ((st.mode & 0o020) !== 0) {
    return { ok: false, reason: `${label}-group-writable` };
  }
  try {
    accessSync(filePath, fsConstants.X_OK);
  } catch (error) {
    return {
      ok: false,
      reason: `${label}-not-executable:${error.code ?? 'EACCES'}`,
    };
  }
  return { ok: true, realPath: realpathSync(filePath) };
}

function detectHostRootLinks() {
  const args = [];
  for (const name of ['bin', 'sbin', 'lib', 'lib64']) {
    const abs = `/${name}`;
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      args.push('--symlink', readlinkSync(abs), abs);
    } else if (st.isDirectory()) {
      args.push('--ro-bind', abs, abs);
    }
  }
  return args;
}

function detectHostCgroupV2Delegation({
  cgroupRoot = '/sys/fs/cgroup',
  procCgroupPath = '/proc/self/cgroup',
} = {}) {
  const controllersFile = join(cgroupRoot, 'cgroup.controllers');
  if (!existsSync(controllersFile)) {
    return false;
  }
  try {
    const procText = readFileSync(procCgroupPath, 'utf8');
    const unified = procText.split('\n').find((line) => line.startsWith('0::'));
    if (!unified) return false;
    const relPath = unified.slice(3).replace(/^\/+/, '');
    const ownCgroupDir = relPath ? join(cgroupRoot, relPath) : cgroupRoot;
    const ownControllers = readFileSync(
      join(ownCgroupDir, 'cgroup.controllers'),
      'utf8',
    )
      .trim()
      .split(/\s+/);
    if (
      !ownControllers.includes('memory') ||
      !ownControllers.includes('pids')
    ) {
      return false;
    }
    accessSync(ownCgroupDir, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

const NESTED_USERNS_DENIAL_RE =
  /No permissions to creat(?:e|ing)(?: a)? new namespace|Operation not permitted|Creating new namespace failed|\bEPERM\b/i;

export function parseBwrapProbeOutput(stdout, hostNamespaces) {
  const [nsAndMount = '', rest = ''] = stdout.split('---STATUS---');
  const [nsSection = '', mountSection = ''] =
    nsAndMount.split('---MOUNTINFO---');
  const [statusSection = '', nestedAndPy = ''] = rest.split('---NESTED---');
  const hasPySection = nestedAndPy.includes('---PYTHON3---');
  const [nestedSection = '', pySection = ''] =
    nestedAndPy.split('---PYTHON3---');

  const insideNs = {};
  for (const line of nsSection.split('\n')) {
    const match = /^NS:([a-z]+)=(.+)$/.exec(line.trim());
    if (match) insideNs[match[1]] = match[2].trim();
  }
  const namespacesUnshared = BWRAP_REQUIRED_NAMESPACES.filter(
    (name) =>
      insideNs[name] &&
      insideNs[name] !== 'ERR' &&
      hostNamespaces[name] &&
      insideNs[name] !== hostNamespaces[name],
  );

  const rootMountLine =
    mountSection.split('\n').find((line) => line.includes(' / / ')) ?? '';
  const rootFsType = rootMountLine.includes(' - ')
    ? rootMountLine.split(' - ')[1].trim().split(/\s+/)[0]
    : '';

  const statusMap = {};
  for (const line of statusSection.split('\n')) {
    const match = /^(CapEff|NoNewPrivs|Seccomp):\s*(.+)$/.exec(line.trim());
    if (match) statusMap[match[1]] = match[2].trim();
  }

  const [rcLine = '', ...errLines] = nestedSection.trim().split('\n');
  const rcMatch = /^RC=(\d+)$/.exec(rcLine.trim());
  const nestedRc = rcMatch ? Number(rcMatch[1]) : null;
  const nestedErr = errLines.join('\n').trim();
  // Require Seccomp: 2 AND a non-zero exit that is NOT shell 126/127 (not
  // found / not executable) AND a real namespace/EPERM denial message so an
  // environmental userns refusal or missing binary cannot masquerade as
  // seccomp enforcement.
  const nestedUsernsBlocked =
    statusMap.Seccomp === '2' &&
    nestedRc !== null &&
    nestedRc !== 0 &&
    nestedRc !== 126 &&
    nestedRc !== 127 &&
    NESTED_USERNS_DENIAL_RE.test(nestedErr);

  return {
    namespacesUnshared,
    minimalRootObserved: rootFsType === 'tmpfs',
    capEffZero: statusMap.CapEff === '0000000000000000',
    noNewPrivs: statusMap.NoNewPrivs === '1',
    seccompMode: statusMap.Seccomp ?? null,
    nestedUsernsBlocked,
    python3Available: hasPySection
      ? pySection.split('\n').some((line) => line.trim() === 'PY3:ok')
      : true,
  };
}

/**
 * Probes Linux Bubblewrap readiness with a live namespace + minimal-root +
 * seccomp enforcement check. Never throws and never falls back to host.
 */
export function probeBwrapCapabilities({
  bwrapBin = DEFAULT_BWRAP_BIN,
  prlimitBin = DEFAULT_PRLIMIT_BIN,
  python3Bin = DEFAULT_PYTHON3_BIN,
  platform = process.platform,
  arch = process.arch,
  seccomp = true,
} = {}) {
  const reasons = [];
  const baseResult = {
    ok: false,
    bwrapAvailable: false,
    bwrapPath: null,
    bwrapVersion: null,
    platform,
    arch,
    namespacesUnshared: [],
    minimalRootObserved: false,
    seccompRequested: Boolean(seccomp),
    seccompSupported: false,
    seccompNestedUsernsBlocked: false,
    python3Available: false,
    // Launcher enforces per-process prlimit caps only (no cgroup scope is
    // created), so never claim cgroup-v2 enforcement in execution records.
    resourceBudgetMode: 'prlimit-only',
    hostCgroupV2Delegated: false,
    prlimitPath: null,
    reasons,
  };

  if (platform !== 'linux') {
    reasons.push(`unsupported-platform:${platform}`);
    return baseResult;
  }

  const binCheck = validateExecutableRegularFile(bwrapBin, 'bwrap');
  if (!binCheck.ok) {
    reasons.push(binCheck.reason);
    return baseResult;
  }
  baseResult.bwrapPath = binCheck.realPath;

  const verRes = spawnSync(binCheck.realPath, ['--version'], {
    encoding: 'utf8',
    timeout: 5000,
  });
  if (verRes.status !== 0) {
    reasons.push(`bwrap-version-failed:${verRes.error?.code ?? verRes.status}`);
    return baseResult;
  }
  const verMatch = /bubblewrap\s+([0-9][0-9A-Za-z._-]*)/.exec(verRes.stdout);
  baseResult.bwrapVersion = verMatch ? verMatch[1] : verRes.stdout.trim();

  const prlimitCheck = validateExecutableRegularFile(prlimitBin, 'prlimit');
  if (prlimitCheck.ok) {
    baseResult.prlimitPath = prlimitCheck.realPath;
  } else {
    reasons.push(prlimitCheck.reason);
  }
  // Every bwrap launch runs `/usr/bin/python3 -I /bwrap-exec.py` inside the
  // minimal root (`/usr` bind). Check host presence here (allowing symlinks
  // such as `/usr/bin/python3 -> python3.11`) AND inside the minimal root below.
  let hostPython3Ok = false;
  try {
    if (typeof python3Bin === 'string' && isAbsolute(python3Bin)) {
      const pyStat = statSync(python3Bin);
      if (pyStat.isFile()) {
        accessSync(python3Bin, fsConstants.X_OK);
        hostPython3Ok = true;
      }
    }
  } catch {
    hostPython3Ok = false;
  }
  if (!hostPython3Ok) {
    reasons.push(`exec-helper-python3-missing:${python3Bin}`);
  }
  baseResult.hostCgroupV2Delegated = detectHostCgroupV2Delegation();

  const hostNamespaces = {};
  for (const name of BWRAP_REQUIRED_NAMESPACES) {
    try {
      hostNamespaces[name] = readlinkSync(`/proc/self/ns/${name}`);
    } catch {
      hostNamespaces[name] = null;
    }
  }

  const bpf = seccomp ? buildNestedUsernsSeccompBpf(arch) : null;
  if (seccomp && !bpf) {
    reasons.push(`seccomp-unsupported-arch:${arch}`);
  }

  let probeTmpDir = null;
  let bpfFd = null;
  try {
    const rootLinkArgs = detectHostRootLinks();
    const bwrapArgs = [
      '--unshare-all',
      '--die-with-parent',
      '--new-session',
      '--tmpfs',
      '/',
      '--ro-bind',
      '/usr',
      '/usr',
      ...rootLinkArgs,
      '--dir',
      '/etc',
      '--ro-bind-try',
      '/etc/ld.so.cache',
      '/etc/ld.so.cache',
      '--ro-bind-try',
      '/etc/alternatives',
      '/etc/alternatives',
      '--dir',
      '/opt',
      '--ro-bind',
      binCheck.realPath,
      '/opt/probe-bwrap',
      '--proc',
      '/proc',
      '--dev',
      '/dev',
      '--tmpfs',
      '/tmp',
    ];
    const stdio = ['ignore', 'pipe', 'pipe'];
    if (bpf) {
      const baseTmp = existsSync('/tmp') ? '/tmp' : tmpdir();
      probeTmpDir = mkdtempSync(join(baseTmp, 'bwrap-probe-'));
      const bpfFile = join(probeTmpDir, 'seccomp.bpf');
      writeFileSync(bpfFile, bpf, { mode: 0o600 });
      bpfFd = openSync(bpfFile, 'r');
      stdio.push(bpfFd);
      bwrapArgs.push('--seccomp', '3');
    }
    const probeScript = [
      'for n in user mnt pid net ipc uts; do',
      '  printf "NS:%s=%s\\n" "$n" "$(readlink /proc/self/ns/$n 2>/dev/null || echo ERR)"',
      'done',
      'echo "---MOUNTINFO---"',
      'cat /proc/self/mountinfo',
      'echo "---STATUS---"',
      'cat /proc/self/status',
      'echo "---NESTED---"',
      'nested_err=$(/opt/probe-bwrap --unshare-user --ro-bind / / -- /usr/bin/true 2>&1)',
      'nested_rc=$?',
      'printf "RC=%s\\n%s\\n" "$nested_rc" "$nested_err"',
      'echo "---PYTHON3---"',
      'if [ -x /usr/bin/python3 ] && /usr/bin/python3 -I -c "import errno,os,signal,stat,sys; print(\'PY3:ok\')" 2>/dev/null; then :; else echo "PY3:missing"; fi',
    ].join('\n');

    bwrapArgs.push('--', '/usr/bin/sh', '-c', probeScript);
    const run = spawnSync(binCheck.realPath, bwrapArgs, {
      encoding: 'utf8',
      env: { HOME: '/tmp', PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      stdio,
      timeout: 15000,
    });
    if (run.status !== 0) {
      reasons.push(
        `bwrap-live-probe-failed:${run.error?.code ?? run.status}:${(run.stderr || '').trim().slice(0, 160)}`,
      );
      return baseResult;
    }

    const parsed = parseBwrapProbeOutput(run.stdout, hostNamespaces);
    baseResult.namespacesUnshared = parsed.namespacesUnshared;
    baseResult.minimalRootObserved = parsed.minimalRootObserved;
    baseResult.seccompSupported = parsed.seccompMode === '2';
    baseResult.seccompNestedUsernsBlocked =
      parsed.seccompMode === '2' && parsed.nestedUsernsBlocked;
    baseResult.python3Available = hostPython3Ok && parsed.python3Available;

    const missingNs = BWRAP_REQUIRED_NAMESPACES.filter(
      (n) => !parsed.namespacesUnshared.includes(n),
    );
    if (missingNs.length > 0) {
      reasons.push(`namespaces-not-unshared:${missingNs.join(',')}`);
    }
    if (!parsed.minimalRootObserved) {
      reasons.push('root-not-tmpfs');
    }
    if (!parsed.capEffZero) {
      reasons.push('capabilities-not-dropped');
    }
    if (!parsed.noNewPrivs) {
      reasons.push('no-new-privs-not-set');
    }
    if (seccomp && !baseResult.seccompNestedUsernsBlocked) {
      reasons.push('seccomp-nested-userns-not-blocked');
    }
    if (hostPython3Ok && !parsed.python3Available) {
      reasons.push(`exec-helper-python3-missing:${DEFAULT_PYTHON3_BIN}`);
    }
  } catch (error) {
    reasons.push(`bwrap-probe-setup-failed:${error.code ?? error.message}`);
    return baseResult;
  } finally {
    if (bpfFd !== null) {
      try {
        closeSync(bpfFd);
      } catch {
        // Ignore close error.
      }
    }
    if (probeTmpDir) {
      rmSync(probeTmpDir, { recursive: true, force: true });
    }
  }

  const ready = reasons.length === 0;
  baseResult.ok = ready;
  baseResult.bwrapAvailable = ready;
  return baseResult;
}

const SENSITIVE_SYSTEM_ROOTS = Object.freeze([
  '/etc',
  '/run',
  '/var/run',
  '/proc',
  '/sys',
  '/dev',
]);

function getTempRoots() {
  const roots = new Set(['/tmp', '/var/tmp', '/private/tmp']);
  try {
    roots.add(realpathSync(tmpdir()));
  } catch {
    // Ignore if tmpdir cannot be resolved.
  }
  return roots;
}

function resolveProtectedHomes(hostHome) {
  const homes = [];
  const addUnique = (p) => {
    if (!p) return;
    // A home of '/' makes every absolute path "inside a protected home", so
    // the sibling-home refusal below becomes unreachable and a sibling home
    // is bound read-write instead of refused.
    if (isFilesystemRoot(p)) {
      throw new Error(
        'cannot enforce sensitive host path boundary: host home directory resolves to the filesystem root',
      );
    }
    if (!homes.includes(p)) homes.push(p);
  };
  if (hostHome === null) {
    const candidateHome = homedir();
    if (typeof candidateHome !== 'string' || !isAbsolute(candidateHome)) {
      throw new Error(
        'cannot enforce sensitive host path boundary: host home directory is unset or non-absolute',
      );
    }
    let resolvedHome;
    try {
      resolvedHome = realpathSync(candidateHome);
    } catch (error) {
      throw new Error(
        `cannot enforce sensitive host path boundary: host home directory unreadable (${error.code ?? 'ENOENT'}): ${candidateHome}`,
      );
    }
    addUnique(resolvedHome);
  } else if (typeof hostHome === 'string' && hostHome !== '') {
    if (!isAbsolute(hostHome)) {
      throw new Error(
        `cannot enforce sensitive host path boundary: hostHome must be an absolute path: ${hostHome}`,
      );
    }
    let resolvedHome;
    try {
      resolvedHome = realpathSync(hostHome);
    } catch (error) {
      throw new Error(
        `cannot enforce sensitive host path boundary: hostHome unreadable (${error.code ?? 'ENOENT'}): ${hostHome}`,
      );
    }
    addUnique(resolvedHome);
  } else {
    throw new Error(
      'cannot enforce sensitive host path boundary: hostHome must be null or a non-empty absolute path',
    );
  }
  try {
    const passwdHome = userInfo().homedir;
    if (typeof passwdHome === 'string' && isAbsolute(passwdHome)) {
      addUnique(realpathSync(passwdHome));
    }
  } catch {
    // Containers without a /etc/passwd entry for the current UID rely on the
    // validated primary home above. A passwd home of '/' is dropped here for
    // the same reason: keeping it would disable the sibling-home refusal.
  }
  return homes;
}

function isSensitiveHostPath(realTarget, protectedHomes, rawTarget = null) {
  if (isFilesystemRoot(realTarget)) return 'filesystem-root';
  if (
    realTarget === '/home' ||
    realTarget === '/Users' ||
    realTarget === '/root'
  ) {
    return 'home-parent-directory';
  }
  for (const sysRoot of SENSITIVE_SYSTEM_ROOTS) {
    if (
      withinPrefix(sysRoot, realTarget) ||
      withinPrefix(realTarget, sysRoot)
    ) {
      return `sensitive-system-path:${sysRoot}`;
    }
  }
  const homes = Array.isArray(protectedHomes)
    ? protectedHomes
    : protectedHomes
      ? [protectedHomes]
      : [];
  const tempRoots = [...getTempRoots()];
  if (tempRoots.includes(realTarget)) {
    return 'temp-root-directory';
  }
  const isUnderTempRoot = (p) => tempRoots.some((tr) => withinPrefix(tr, p));
  for (const realHostHome of homes) {
    if (realTarget === realHostHome || withinPrefix(realTarget, realHostHome)) {
      return 'host-home-directory';
    }
    const matchesPathOrReal = (candidate) => {
      if (
        withinPrefix(candidate, realTarget) ||
        withinPrefix(realTarget, candidate)
      ) {
        return true;
      }
      // A credential store symlinked outside $HOME (e.g. ~/.ssh -> /mnt/keys)
      // has already been realpath-resolved in realTarget, so resolve each
      // candidate too while keeping the lexical match above for absent paths.
      try {
        const resolved = realpathSync(candidate);
        if (
          !isFilesystemRoot(resolved) &&
          !tempRoots.includes(resolved) &&
          (withinPrefix(resolved, realTarget) ||
            withinPrefix(realTarget, resolved))
        ) {
          return true;
        }
      } catch {
        // Absent or dangling credential entry; lexical check above still applies.
      }
      return false;
    };
    for (const rel of CREDENTIAL_REL_BASES) {
      const credAbs = join(realHostHome, rel);
      const credDir = dirname(credAbs);
      const baseLeaf = rel.split('/')[0];
      const credBaseDir = join(realHostHome, baseLeaf);
      if (
        matchesPathOrReal(credAbs) ||
        (credDir !== realHostHome && realTarget === credDir) ||
        matchesPathOrReal(credBaseDir)
      ) {
        return `credential-path:${rel}`;
      }
    }
    // Structural refusal for any hidden top-level dot-entry under a protected
    // home (~/.gnupg, ~/.cargo, ~/.password-store, ~/.m2, ~/.terraform.d, etc.)
    // so credential stores do not depend on a hand-written name list, and
    // without touching CREDENTIAL_PATHS (which feeds host-level prepare refusals).
    // Check realTarget and every realpath-resolved ancestor of rawTarget so a
    // nested symlink like ~/.local/share/keyrings -> /tmp/keys is caught even
    // when $HOME itself is also a symlink.
    const dotCandidates = [realTarget];
    if (typeof rawTarget === 'string' && isAbsolute(rawTarget)) {
      let cur = resolve(rawTarget);
      for (let depth = 0; depth < 64; depth++) {
        dotCandidates.push(cur);
        try {
          dotCandidates.push(realpathSync(cur));
        } catch {
          // Ignore non-existent intermediate segments.
        }
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }
    for (const candidate of dotCandidates) {
      if (withinPrefix(realHostHome, candidate)) {
        const topEntry = relative(realHostHome, candidate).split(sep)[0];
        if (topEntry && topEntry.startsWith('.')) {
          return `home-dot-path:${topEntry}`;
        }
      }
    }
    // Also refuse targets reached through any top-level dot-symlink in a
    // protected home (e.g. ~/.gnupg -> /mnt/keys), even when the caller names
    // the symlink target directly.
    try {
      for (const entry of readdirSync(realHostHome, { withFileTypes: true })) {
        if (!entry.name.startsWith('.') || !entry.isSymbolicLink()) continue;
        try {
          const resolved = realpathSync(join(realHostHome, entry.name));
          if (
            !isFilesystemRoot(resolved) &&
            !tempRoots.includes(resolved) &&
            (withinPrefix(resolved, realTarget) ||
              withinPrefix(realTarget, resolved))
          ) {
            return `home-dot-symlink:${entry.name}`;
          }
        } catch {
          // Dangling dot-symlink cannot match a live realTarget.
        }
      }
    } catch {
      // Unreadable home is already rejected by resolveProtectedHomes.
    }
  }
  const insideAnyProtectedHome = homes.some((h) => withinPrefix(h, realTarget));
  if (!insideAnyProtectedHome) {
    if (
      withinPrefix('/home', realTarget) ||
      withinPrefix('/Users', realTarget)
    ) {
      return 'sibling-home-directory';
    }
    for (const realHostHome of homes) {
      const homeParent = dirname(realHostHome);
      const allowParentSiblingGuard =
        !isFilesystemRoot(homeParent) &&
        !tempRoots.includes(homeParent) &&
        !isUnderTempRoot(homeParent);
      if (allowParentSiblingGuard && withinPrefix(homeParent, realTarget)) {
        return 'sibling-home-directory';
      }
    }
  }
  return null;
}

function resolveCompanionReviewThreads(realContext, contextSnapshot) {
  // Primary path: `prepare --execution bwrap --context-out` embeds the review
  // snapshot directly inside the digest-bound host context (`reviewState`), so
  // no second host file is ever written beside `--context-out`, eliminating all
  // sibling filename collisions and cross-PR overwrites.
  if (
    contextSnapshot &&
    Object.prototype.hasOwnProperty.call(contextSnapshot, 'reviewState')
  ) {
    const embedded = contextSnapshot.reviewState;
    if (embedded === null) {
      return { text: null, error: null };
    }
    if (typeof embedded !== 'object' || Array.isArray(embedded)) {
      return {
        text: null,
        error: 'host context reviewState metadata is malformed',
      };
    }
    return { text: `${JSON.stringify(embedded, null, 2)}\n`, error: null };
  }
  const meta = contextSnapshot?.reviewThreads;
  // Explicit digest-bound companion reference (`reviewThreads: null` or
  // `{ file, sha256 }`) for snapshots produced by an earlier format.
  if (meta === null) {
    return { text: null, error: null };
  }
  if (meta !== undefined) {
    if (
      typeof meta !== 'object' ||
      Array.isArray(meta) ||
      typeof meta.file !== 'string' ||
      meta.file.length === 0 ||
      meta.file !== basename(meta.file) ||
      meta.file === '.' ||
      meta.file === '..' ||
      meta.file.includes('/') ||
      meta.file.includes('\\') ||
      typeof meta.sha256 !== 'string' ||
      !SHA256_RE.test(meta.sha256)
    ) {
      return {
        text: null,
        error: 'host context reviewThreads metadata is malformed',
      };
    }
    const boundPath = join(dirname(realContext), meta.file);
    const rtRead = readSingleLinkJsonFile(boundPath, 'review threads snapshot');
    if (rtRead.error) {
      return { text: null, error: rtRead.error };
    }
    const actualSha = createHash('sha256')
      .update(rtRead.text, 'utf8')
      .digest('hex');
    if (actualSha !== meta.sha256) {
      return {
        text: null,
        error: `review-threads.json sha256 mismatch for ${meta.file}: expected ${meta.sha256}, got ${actualSha}`,
      };
    }
    return { text: rtRead.text, error: null };
  }
  // Legacy fallback for contexts carrying neither embedded `reviewState` nor
  // digest-bound `reviewThreads`: accept ONLY a PR-numbered companion
  // `pr<N>-review-threads.json` (reading `pr` or legacy `number`), because bare
  // `review-threads.json` and unbound `<context>.review-threads.json` carry no
  // PR identity and could belong to a different PR prepared earlier at the same
  // path. If an unowned companion file sits beside a legacy context without a
  // PR-numbered file, fail closed and demand re-running `prepare --execution bwrap`.
  const ctxBase = basename(realContext);
  const prNumber =
    Number.isInteger(contextSnapshot?.pr) && contextSnapshot.pr > 0
      ? contextSnapshot.pr
      : Number.isInteger(contextSnapshot?.number) && contextSnapshot.number > 0
        ? contextSnapshot.number
        : null;
  if (prNumber !== null) {
    const prNumberedPath = join(
      dirname(realContext),
      `pr${prNumber}-review-threads.json`,
    );
    let st = null;
    try {
      st = lstatSync(prNumberedPath);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        return {
          text: null,
          error: `review-threads.json unreadable (${error.code ?? 'ERR'}): ${prNumberedPath}`,
        };
      }
    }
    if (st !== null) {
      const rtRead = readSingleLinkJsonFile(
        prNumberedPath,
        'review threads snapshot',
      );
      if (rtRead.error) {
        return { text: null, error: rtRead.error };
      }
      return { text: rtRead.text, error: null };
    }
  }
  for (const unownedPath of [
    join(dirname(realContext), `${ctxBase}.review-threads.json`),
    join(dirname(realContext), 'review-threads.json'),
  ]) {
    if (unownedPath === realContext) continue;
    try {
      lstatSync(unownedPath);
      return {
        text: null,
        error: `ambiguous unowned review-threads file beside legacy context without embedded reviewState (${unownedPath}) — re-run prepare --execution bwrap so review threads are bound inside the context snapshot`,
      };
    } catch (error) {
      if (error.code !== 'ENOENT') {
        return {
          text: null,
          error: `review-threads.json unreadable (${error.code ?? 'ERR'}): ${unownedPath}`,
        };
      }
    }
  }
  return { text: null, error: null };
}

function readSingleLinkJsonFile(
  filePath,
  label,
  maxBytes = MAX_HOST_JSON_BYTES,
) {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (error) {
    return {
      error: `${label} unreadable (${error.code ?? 'ENOENT'})`,
      text: null,
      parsed: null,
    };
  }
  if (st.isSymbolicLink()) {
    return {
      error: `${label} must not be a symlink`,
      text: null,
      parsed: null,
    };
  }
  if (!st.isFile()) {
    return {
      error: `${label} must be a regular file`,
      text: null,
      parsed: null,
    };
  }
  if (st.nlink !== 1) {
    return {
      error: `${label} must be a single-link file (nlink=${st.nlink})`,
      text: null,
      parsed: null,
    };
  }
  if (st.size > maxBytes) {
    return { error: `${label} exceeds maximum size`, text: null, parsed: null };
  }
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    return {
      error: `${label} unreadable (${error.code ?? 'ERR'})`,
      text: null,
      parsed: null,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: `${label} is not valid JSON`, text: null, parsed: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      error: `${label} must be a JSON object`,
      text: null,
      parsed: null,
    };
  }
  return { error: null, text, parsed };
}

// Positive evidence that the sandboxed workload was actually reached. bwrap
// exits non-zero both when its own mount setup fails and when the command
// returns non-zero, so the exit code alone cannot tell a round that never ran
// from one that ran and failed. The wrapper writes this marker only after the
// command resolves, then execs it; the host refuses to certify a round whose
// marker is absent.
export const ROUND_START_MARKER = '.verify-round-started';
export const GUEST_CONTEXT_PATH = '/verify-context.json';
export const GUEST_REVIEW_THREADS_PATH = '/review-threads.json';
export const EXEC_HELPER_GUEST_PATH = '/bwrap-exec.py';
const EXEC_HELPER_SOURCE = readFileSync(
  fileURLToPath(new URL('./verify-pr-bwrap-exec.py', import.meta.url)),
);
// Fixed because the sandbox owns its netns: nothing else can bind it, and a
// dynamic port would have to be discovered before the workload starts.
export const PROXY_BRIDGE_PORT = 8317;
export const PROXY_BRIDGE_GUEST_PATH = '/proxy-bridge.mjs';
const BRIDGE_SOURCE = readFileSync(
  fileURLToPath(new URL('./verify-pr-proxy-bridge.mjs', import.meta.url)),
);

// Every host path the plan binds into the sandbox, resolved. `--ro-bind-try`
// sources may be absent on this host; those bind nothing and are skipped.
// Scanning stops at `--` so workload arguments shaped like `--ro-bind /path`
// are never misreported as sandbox mount sources.
export function bindSourceRoots(argv) {
  const roots = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--') break;
    if (
      argv[i] !== '--bind' &&
      argv[i] !== '--ro-bind' &&
      argv[i] !== '--bind-try' &&
      argv[i] !== '--ro-bind-try'
    ) {
      continue;
    }
    const src = argv[i + 1];
    i += 2;
    if (typeof src !== 'string' || !isAbsolute(src)) continue;
    try {
      const real = realpathSync(src);
      if (!roots.includes(real)) roots.push(real);
    } catch {
      // Absent source: nothing is bound from it.
    }
  }
  return roots;
}

/**
 * Builds a deterministic, credential-free Bubblewrap launch plan.
 * Refuses mounting `/` or host `$HOME`, credential paths, or credential env
 * vars so the sandbox never degrades into `--ro-bind / /`.
 */
export function buildBwrapLaunchPlan({
  runId,
  bwrapPath = DEFAULT_BWRAP_BIN,
  prCloneDir,
  artifactDir,
  trustedScriptsDir = null,
  toolchainBinds = [],
  proxySocketDir = null,
  envVars = {},
  command,
  uid = typeof process.getuid === 'function' ? process.getuid() : 1000,
  gid = typeof process.getgid === 'function' ? process.getgid() : 1000,
  seccompBpf = null,
  prlimitPath = null,
  maxNproc = DEFAULT_MAX_NPROC,
  maxFsizeBytes = DEFAULT_MAX_FSIZE_BYTES,
  workCwd = '/work',
  hostHome = null,
  contextFile = null,
  contextContent = null,
  reviewThreadsContent = undefined,
  proxyBridgePort = null,
  guestNodePath = 'node',
  guestApiKey = null,
} = {}) {
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) {
    throw new Error(
      `invalid runId ${JSON.stringify(runId)}: expected 2..32 chars matching ${RUN_ID_RE}`,
    );
  }
  if (typeof bwrapPath !== 'string' || !isAbsolute(bwrapPath)) {
    throw new Error('bwrapPath must be an absolute path');
  }
  if (typeof prCloneDir !== 'string' || !isAbsolute(prCloneDir)) {
    throw new Error('prCloneDir must be an absolute path');
  }
  if (typeof artifactDir !== 'string' || !isAbsolute(artifactDir)) {
    throw new Error('artifactDir must be an absolute path');
  }
  if (
    typeof workCwd !== 'string' ||
    !workCwd.startsWith('/') ||
    workCwd.includes('\0')
  ) {
    throw new Error('workCwd must be a POSIX absolute path starting with "/"');
  }
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    command.some((part) => typeof part !== 'string' || part.length === 0)
  ) {
    throw new Error('command must be a non-empty array of non-empty strings');
  }

  const resolvedHostHome = resolveProtectedHomes(hostHome);

  const realPrClone = realpathSync(prCloneDir);
  if (!lstatSync(realPrClone).isDirectory()) {
    throw new Error(`prCloneDir is not a directory: ${prCloneDir}`);
  }
  const cloneSensitive = isSensitiveHostPath(
    realPrClone,
    resolvedHostHome,
    prCloneDir,
  );
  if (cloneSensitive) {
    throw new Error(
      `prCloneDir points to sensitive host path (${cloneSensitive}): ${realPrClone}`,
    );
  }

  const realArtifact = realpathSync(artifactDir);
  if (!lstatSync(realArtifact).isDirectory()) {
    throw new Error(`artifactDir is not a directory: ${artifactDir}`);
  }
  const artifactSensitive = isSensitiveHostPath(
    realArtifact,
    resolvedHostHome,
    artifactDir,
  );
  if (artifactSensitive) {
    throw new Error(
      `artifactDir points to sensitive host path (${artifactSensitive}): ${realArtifact}`,
    );
  }
  if (realArtifact === realPrClone || withinPrefix(realArtifact, realPrClone)) {
    throw new Error(
      `artifactDir must not equal or contain prCloneDir: ${realArtifact}`,
    );
  }

  let realTrustedScripts = null;
  if (trustedScriptsDir !== null) {
    if (
      typeof trustedScriptsDir !== 'string' ||
      !isAbsolute(trustedScriptsDir)
    ) {
      throw new Error('trustedScriptsDir must be an absolute path');
    }
    realTrustedScripts = realpathSync(trustedScriptsDir);
    if (!lstatSync(realTrustedScripts).isDirectory()) {
      throw new Error(
        `trustedScriptsDir is not a directory: ${trustedScriptsDir}`,
      );
    }
    const trustedSensitive = isSensitiveHostPath(
      realTrustedScripts,
      resolvedHostHome,
      trustedScriptsDir,
    );
    if (trustedSensitive) {
      throw new Error(
        `trustedScriptsDir points to sensitive host path (${trustedSensitive}): ${realTrustedScripts}`,
      );
    }
    if (
      withinPrefix(realPrClone, realTrustedScripts) ||
      withinPrefix(realTrustedScripts, realPrClone) ||
      withinPrefix(realArtifact, realTrustedScripts) ||
      withinPrefix(realTrustedScripts, realArtifact)
    ) {
      throw new Error(
        `trustedScriptsDir must not overlap writable prCloneDir or artifactDir: ${realTrustedScripts}`,
      );
    }
  }

  const normalizedToolchains = [];
  const seenNames = new Set();
  for (const entry of toolchainBinds) {
    if (!entry || typeof entry !== 'object') {
      throw new Error('each toolchain bind must be { hostPath, name }');
    }
    const { hostPath, name } = entry;
    if (typeof name !== 'string' || !TOOLCHAIN_NAME_RE.test(name)) {
      throw new Error(
        `invalid toolchain name ${JSON.stringify(name)}: expected ${TOOLCHAIN_NAME_RE}`,
      );
    }
    if (seenNames.has(name)) {
      throw new Error(`duplicate toolchain mount name: ${name}`);
    }
    if (typeof hostPath !== 'string' || !isAbsolute(hostPath)) {
      throw new Error(`toolchain hostPath must be absolute: ${hostPath}`);
    }
    const realTool = realpathSync(hostPath);
    if (!lstatSync(realTool).isDirectory()) {
      throw new Error(`toolchain hostPath is not a directory: ${hostPath}`);
    }
    const sensitive = isSensitiveHostPath(realTool, resolvedHostHome, hostPath);
    if (sensitive) {
      throw new Error(
        `refusing toolchain bind for sensitive host path (${sensitive}): ${realTool}`,
      );
    }
    if (
      withinPrefix(realPrClone, realTool) ||
      withinPrefix(realTool, realPrClone) ||
      withinPrefix(realArtifact, realTool) ||
      withinPrefix(realTool, realArtifact)
    ) {
      throw new Error(
        `refusing toolchain bind overlapping writable prCloneDir or artifactDir: ${realTool}`,
      );
    }
    seenNames.add(name);
    normalizedToolchains.push({
      hostPath: realTool,
      guestPath: `/opt/${name}`,
      name,
    });
  }

  let realProxyDir = null;
  if (proxySocketDir !== null) {
    if (typeof proxySocketDir !== 'string' || !isAbsolute(proxySocketDir)) {
      throw new Error('proxySocketDir must be an absolute path');
    }
    realProxyDir = realpathSync(proxySocketDir);
    if (!lstatSync(realProxyDir).isDirectory()) {
      throw new Error(`proxySocketDir is not a directory: ${proxySocketDir}`);
    }
    const proxySensitive = isSensitiveHostPath(
      realProxyDir,
      resolvedHostHome,
      proxySocketDir,
    );
    if (proxySensitive) {
      throw new Error(
        `proxySocketDir points to sensitive host path (${proxySensitive}): ${realProxyDir}`,
      );
    }
    if (
      withinPrefix(realPrClone, realProxyDir) ||
      withinPrefix(realProxyDir, realPrClone) ||
      withinPrefix(realArtifact, realProxyDir) ||
      withinPrefix(realProxyDir, realArtifact)
    ) {
      throw new Error(
        `refusing proxySocketDir overlapping writable prCloneDir or artifactDir: ${realProxyDir}`,
      );
    }
  }

  const safeEnvEntries = {};
  if (envVars && typeof envVars === 'object') {
    for (const [key, value] of Object.entries(envVars)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        throw new Error(`invalid environment variable name: ${key}`);
      }
      if (
        CREDENTIAL_ENV_SET.has(key) ||
        (!ALLOWED_PROXY_ENV.has(key) && SECRET_ENV_NAME_RE.test(key))
      ) {
        throw new Error(
          `refusing credential environment variable in bwrap plan: ${key}`,
        );
      }
      if (key === 'HOME' || key === 'QWEN_HOME') {
        throw new Error(
          `refusing ${key} override in bwrap plan: sandbox home is pinned to /home/verify`,
        );
      }
      if (key === 'PATH') {
        throw new Error(
          'refusing PATH override in bwrap plan: use toolchainBinds to extend sandbox PATH',
        );
      }
      if (typeof value !== 'string') {
        throw new Error(`envVars.${key} must be a string`);
      }
      safeEnvEntries[key] = value;
    }
  }

  const pathSegments = [];
  for (const tc of normalizedToolchains) {
    if (existsSync(join(tc.hostPath, 'bin'))) {
      pathSegments.push(`${tc.guestPath}/bin`);
    }
  }
  pathSegments.push('/usr/bin', '/bin');
  const env = {
    HOME: '/home/verify',
    PATH: pathSegments.join(':'),
    LANG: 'C.UTF-8',
    ...safeEnvEntries,
  };
  // The provider refuses to start without an API key, so the round would be
  // certified for a workload that never dialled. This is the per-round proxy
  // token, not a host credential, and it is set here rather than accepted
  // through envVars so a caller can never supply OPENAI_API_KEY itself.
  if (guestApiKey !== null) {
    if (typeof guestApiKey !== 'string' || guestApiKey === '') {
      throw new Error('guestApiKey must be a non-empty string');
    }
    env.OPENAI_API_KEY = guestApiKey;
  }

  const dataFiles = [
    {
      guestPath: '/etc/passwd',
      filename: 'passwd',
      content: Buffer.from(
        `verify:x:${uid}:${gid}:verify:/home/verify:/usr/bin/bash\n`,
        'utf8',
      ),
    },
    {
      guestPath: '/etc/group',
      filename: 'group',
      content: Buffer.from(`verify:x:${gid}:\n`, 'utf8'),
    },
    {
      guestPath: '/etc/hosts',
      filename: 'hosts',
      content: Buffer.from('127.0.0.1 localhost\n::1 localhost\n', 'utf8'),
    },
    {
      guestPath: '/etc/nsswitch.conf',
      filename: 'nsswitch.conf',
      content: Buffer.from(
        'hosts: files\npasswd: files\ngroup: files\n',
        'utf8',
      ),
    },
  ];
  dataFiles.push({
    guestPath: EXEC_HELPER_GUEST_PATH,
    filename: 'bwrap-exec.py',
    content: EXEC_HELPER_SOURCE,
  });
  if (proxyBridgePort !== null) {
    // Delivered as bind-data rather than a file in the proxy directory: the
    // reaper removes that directory with a non-recursive rmdir on purpose, so
    // an extra file there would fail teardown closed.
    dataFiles.push({
      guestPath: PROXY_BRIDGE_GUEST_PATH,
      filename: 'proxy-bridge.mjs',
      content: BRIDGE_SOURCE,
    });
  }

  const artifactInsideClone = withinPrefix(realPrClone, realArtifact);
  const rootLinkArgs = detectHostRootLinks();

  const bwrapArgs = [
    '--unshare-all',
    '--hostname',
    'verify-bwrap',
    '--die-with-parent',
    '--new-session',
    '--tmpfs',
    '/',
    '--ro-bind',
    '/usr',
    '/usr',
    ...rootLinkArgs,
    '--dir',
    '/etc',
    '--ro-bind-try',
    '/etc/ld.so.cache',
    '/etc/ld.so.cache',
    '--ro-bind-try',
    '/etc/alternatives',
    '/etc/alternatives',
    '--ro-bind-try',
    '/etc/ssl/certs/ca-certificates.crt',
    '/etc/ssl/certs/ca-certificates.crt',
    '--ro-bind-try',
    '/etc/ssl/certs/ca-bundle.crt',
    '/etc/ssl/certs/ca-bundle.crt',
    '--ro-bind-try',
    '/etc/ssl/cert.pem',
    '/etc/ssl/cert.pem',
    '--ro-bind-try',
    '/etc/ssl/openssl.cnf',
    '/etc/ssl/openssl.cnf',
    '--ro-bind-try',
    '/etc/pki/tls/certs/ca-bundle.crt',
    '/etc/pki/tls/certs/ca-bundle.crt',
    '--ro-bind-try',
    '/etc/pki/tls/certs/ca-bundle.trust.crt',
    '/etc/pki/tls/certs/ca-bundle.trust.crt',
    '--ro-bind-try',
    '/etc/pki/tls/cert.pem',
    '/etc/pki/tls/cert.pem',
    '--ro-bind-try',
    '/etc/pki/tls/openssl.cnf',
    '/etc/pki/tls/openssl.cnf',
    '--ro-bind-try',
    '/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem',
    '/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem',
    '--ro-bind-try',
    '/etc/pki/ca-trust/extracted/openssl/ca-bundle.trust.crt',
    '/etc/pki/ca-trust/extracted/openssl/ca-bundle.trust.crt',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--dir',
    '/home',
    '--tmpfs',
    '/home/verify',
    '--bind',
    realPrClone,
    '/work',
  ];

  if (!artifactInsideClone) {
    bwrapArgs.push('--bind', realArtifact, '/artifacts');
  }
  if (realTrustedScripts) {
    bwrapArgs.push('--ro-bind', realTrustedScripts, '/trusted-scripts');
  }
  if (normalizedToolchains.length > 0) {
    bwrapArgs.push('--dir', '/opt');
    for (const tc of normalizedToolchains) {
      bwrapArgs.push('--ro-bind', tc.hostPath, tc.guestPath);
    }
  }
  if (realProxyDir) {
    bwrapArgs.push('--ro-bind', realProxyDir, '/proxy');
  }
  // Deliver the verified context snapshot via --ro-bind-data (immutable bytes
  // captured at verification time) rather than live-binding the host file path,
  // so a concurrent `prepare` reusing `--context-out` cannot change what the
  // sandbox reads while execution-record.json binds the original digest. When a
  // companion `review-threads.json` is present beside the context, deliver it
  // read-only at `/review-threads.json` so standard workloads receive it too.
  let contextBytes = null;
  let reviewThreadsBytes = null;
  let realContextFile = null;
  if (contextContent !== null) {
    if (
      typeof contextContent !== 'string' &&
      !Buffer.isBuffer(contextContent)
    ) {
      throw new Error('contextContent must be a string or Buffer');
    }
    contextBytes = Buffer.isBuffer(contextContent)
      ? contextContent
      : Buffer.from(contextContent, 'utf8');
    if (contextBytes.length > MAX_HOST_CONTEXT_BYTES) {
      throw new Error(
        `host context exceeds maximum size (${contextBytes.length} > ${MAX_HOST_CONTEXT_BYTES})`,
      );
    }
  }
  if (contextFile !== null) {
    if (typeof contextFile !== 'string' || !isAbsolute(contextFile)) {
      throw new Error('contextFile must be an absolute path');
    }
    realContextFile = realpathSync(contextFile);
    const contextSt = lstatSync(realContextFile);
    if (!contextSt.isFile()) {
      throw new Error(`contextFile is not a regular file: ${contextFile}`);
    }
    if (contextBytes === null) {
      if (contextSt.size > MAX_HOST_CONTEXT_BYTES) {
        throw new Error(
          `host context exceeds maximum size (${contextSt.size} > ${MAX_HOST_CONTEXT_BYTES}): ${contextFile}`,
        );
      }
      contextBytes = readFileSync(realContextFile);
    }
  }
  if (reviewThreadsContent !== undefined && reviewThreadsContent !== null) {
    if (
      typeof reviewThreadsContent !== 'string' &&
      !Buffer.isBuffer(reviewThreadsContent)
    ) {
      throw new Error('reviewThreadsContent must be a string or Buffer');
    }
    reviewThreadsBytes = Buffer.isBuffer(reviewThreadsContent)
      ? reviewThreadsContent
      : Buffer.from(reviewThreadsContent, 'utf8');
  } else if (reviewThreadsContent === undefined && realContextFile !== null) {
    let parsedCtx = null;
    if (contextBytes !== null) {
      try {
        parsedCtx = JSON.parse(contextBytes.toString('utf8'));
      } catch {
        parsedCtx = null;
      }
    }
    const resolvedRt = resolveCompanionReviewThreads(
      realContextFile,
      parsedCtx,
    );
    if (resolvedRt.error) {
      throw new Error(resolvedRt.error);
    }
    if (resolvedRt.text !== null) {
      reviewThreadsBytes = Buffer.from(resolvedRt.text, 'utf8');
    }
  }
  if (contextBytes !== null) {
    dataFiles.push({
      guestPath: GUEST_CONTEXT_PATH,
      filename: 'verify-context.json',
      content: contextBytes,
    });
  }
  if (reviewThreadsBytes !== null) {
    dataFiles.push({
      guestPath: GUEST_REVIEW_THREADS_PATH,
      filename: 'review-threads.json',
      content: reviewThreadsBytes,
    });
  }

  let nextFd = 3;
  const fdDescriptors = [];
  for (const df of dataFiles) {
    bwrapArgs.push('--ro-bind-data', String(nextFd), df.guestPath);
    fdDescriptors.push({
      fd: nextFd,
      filename: df.filename,
      content: df.content,
    });
    nextFd += 1;
  }

  let seccompApplied = false;
  if (seccompBpf !== null && seccompBpf !== undefined) {
    if (
      !Buffer.isBuffer(seccompBpf) ||
      seccompBpf.length === 0 ||
      seccompBpf.length % 8 !== 0
    ) {
      throw new Error(
        'seccompBpf must be null or a non-empty 8-byte-aligned classic BPF Buffer',
      );
    }
    bwrapArgs.push('--seccomp', String(nextFd));
    fdDescriptors.push({
      fd: nextFd,
      filename: 'seccomp.bpf',
      content: seccompBpf,
    });
    nextFd += 1;
    seccompApplied = true;
  }

  bwrapArgs.push('--chdir', workCwd, '--');

  const requestedCaps =
    (Number.isInteger(maxFsizeBytes) && maxFsizeBytes > 0) ||
    (Number.isInteger(maxNproc) && maxNproc > 0);
  if (
    requestedCaps &&
    !(typeof prlimitPath === 'string' && isAbsolute(prlimitPath))
  ) {
    throw new Error(
      'prlimitPath must be an absolute path when positive resource caps (maxFsizeBytes/maxNproc) are requested',
    );
  }
  const prlimitFlags = [];
  if (typeof prlimitPath === 'string' && isAbsolute(prlimitPath)) {
    if (Number.isInteger(maxFsizeBytes) && maxFsizeBytes > 0) {
      prlimitFlags.push(`--fsize=${maxFsizeBytes}`);
    }
    if (Number.isInteger(maxNproc) && maxNproc > 0) {
      prlimitFlags.push(`--nproc=${maxNproc}`);
    }
  }
  const prlimitApplied = prlimitFlags.length > 0;
  if (prlimitApplied) {
    bwrapArgs.push(prlimitPath, ...prlimitFlags, '--');
  }
  const guestArtifactPath = artifactInsideClone
    ? `/work${realArtifact.slice(realPrClone.length).split(sep).join('/')}`
    : '/artifacts';
  const guestMarkerPath = `${guestArtifactPath}/${ROUND_START_MARKER}`;
  // `command -v` resolves the program the way exec will, so a missing or
  // non-executable command leaves no marker: the sandbox started but the
  // workload never did, and the round must not be certified.
  //
  // With the model proxy enabled, the shipped CLI needs an HTTP baseURL while
  // the host proxy listens on a Unix socket. Loopback is up inside the unshared
  // netns, so a loopback-only bridge is started first and the workload only
  // runs once it signals readiness; a bridge that never comes up fails closed.
  const bridgeReadyPath = '/tmp/verify-proxy-ready';
  const bridgeBlock =
    proxyBridgePort === null
      ? ''
      : `"${guestNodePath}" ${PROXY_BRIDGE_GUEST_PATH} ${proxyBridgePort} /proxy/model.sock ${bridgeReadyPath} &\n` +
        `i=0\nwhile [ ! -f ${bridgeReadyPath} ] && [ "$i" -lt 200 ]; do i=$((i+1)); sleep 0.05; done\n` +
        `[ -f ${bridgeReadyPath} ] || exit 127\n`;
  // Delegate exec certification to the read-only `--ro-bind-data` helper
  // (`/bwrap-exec.py`, invoked with `python3 -I` isolated mode). It uses a
  // kernel `O_CLOEXEC` pipe + fork + direct `os.execve` so the marker is
  // written if and only if the kernel actually execs the workload (closing
  // UTF-8 BOM shebangs, missing ELF dynamic loaders, and unmodelled binfmt
  // corners while still certifying workloads that run and exit 126/127).
  bwrapArgs.push(
    '/usr/bin/sh',
    '-c',
    `${bridgeBlock}exec /usr/bin/python3 -I ${EXEC_HELPER_GUEST_PATH} "$0" "$@"`,
    guestMarkerPath,
    ...command,
  );

  const policySummary = {
    backend: 'bwrap',
    minimalRoot: true,
    unshareAll: true,
    hostnameIsolated: true,
    dieWithParent: true,
    newSession: true,
    seccompApplied,
    seccompSha256: seccompApplied
      ? createHash('sha256').update(seccompBpf).digest('hex')
      : null,
    prlimitApplied,
    maxNproc:
      prlimitApplied && Number.isInteger(maxNproc) && maxNproc > 0
        ? maxNproc
        : null,
    maxFsizeBytes:
      prlimitApplied && Number.isInteger(maxFsizeBytes) && maxFsizeBytes > 0
        ? maxFsizeBytes
        : null,
    toolchainMounts: normalizedToolchains.map((tc) => tc.guestPath),
    trustedScriptsMounted: Boolean(realTrustedScripts),
    proxySocketMounted: Boolean(realProxyDir),
    proxyBridgePort,
    contextMounted: Boolean(contextBytes),
    reviewThreadsMounted: Boolean(reviewThreadsBytes),
    startMarkerPath: guestMarkerPath,
    artifactInsideClone,
    workCwd,
    envKeys: Object.keys(env).sort(),
    command,
  };

  return {
    runId,
    bwrapPath,
    argv: bwrapArgs,
    env,
    fdDescriptors,
    seccompApplied,
    prlimitApplied,
    artifactGuestPath: guestArtifactPath,
    startMarkerGuestPath: guestMarkerPath,
    contextMounted: Boolean(contextBytes),
    reviewThreadsMounted: Boolean(reviewThreadsBytes),
    launchPolicyDigest: sha256Json(policySummary),
    policySummary,
  };
}

function validateDirNoSymlinkPrefix(
  dirPath,
  label,
  { mustExist = false } = {},
) {
  if (
    typeof dirPath !== 'string' ||
    !isAbsolute(dirPath) ||
    dirPath.includes('\0')
  ) {
    return `${label} must be an absolute path without NUL bytes: ${dirPath}`;
  }
  const rawParts = dirPath.split(/\/+/);
  let cursor = '/';
  let missingPrefix = false;
  for (let i = 1; i < rawParts.length; i += 1) {
    const part = rawParts[i];
    if (!part || part === '.') continue;
    if (part === '..') {
      if (missingPrefix) {
        return `${label} path contains invalid ".." traversal through missing component: ${dirPath}`;
      }
      cursor = dirname(cursor);
      continue;
    }
    cursor = cursor === '/' ? `/${part}` : `${cursor}/${part}`;
    if (missingPrefix) {
      continue;
    }
    try {
      const st = lstatSync(cursor);
      if (st.isSymbolicLink()) {
        return `${label} path contains symbolic link at ${cursor}: ${dirPath}`;
      }
      if (!st.isDirectory()) {
        return `${label} path component is not a directory at ${cursor}: ${dirPath}`;
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        missingPrefix = true;
      } else {
        return `${label} path unreadable at ${cursor} (${error.code ?? 'ERR'}): ${dirPath}`;
      }
    }
  }
  if (mustExist) {
    try {
      const st = lstatSync(cursor);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return `${label} must be a real directory: ${dirPath}`;
      }
    } catch (error) {
      return `${label} invalid (${error.code ?? 'ENOENT'}): ${dirPath}`;
    }
  }
  return null;
}

function readSingleLinkKeyFile(filePath) {
  if (typeof filePath !== 'string' || !isAbsolute(filePath)) {
    return {
      error: '--model-key-file must be an absolute path',
      value: null,
      realPath: null,
    };
  }
  let st;
  try {
    st = lstatSync(filePath);
  } catch (error) {
    return {
      error: `--model-key-file unreadable (${error.code ?? 'ENOENT'})`,
      value: null,
      realPath: null,
    };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    return {
      error: '--model-key-file must be a single-link regular file',
      value: null,
      realPath: null,
    };
  }
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    return {
      error:
        '--model-key-file must not be group/world readable or writable (chmod 600)',
      value: null,
      realPath: null,
    };
  }
  if (st.size > MAX_HOST_JSON_BYTES) {
    return {
      error: '--model-key-file exceeds maximum size',
      value: null,
      realPath: null,
    };
  }
  let realPath;
  try {
    realPath = realpathSync(filePath);
  } catch (error) {
    return {
      error: `--model-key-file unreadable (${error.code ?? 'ERR'})`,
      value: null,
      realPath: null,
    };
  }
  let raw;
  try {
    raw = readFileSync(realPath, 'utf8');
  } catch (error) {
    return {
      error: `--model-key-file unreadable (${error.code ?? 'ERR'})`,
      value: null,
      realPath: null,
    };
  }
  const key = raw.trim();
  if (!key) {
    return { error: '--model-key-file is empty', value: null, realPath: null };
  }
  return { error: null, value: key, realPath };
}

function verifyPrCloneHead(realPrClone, expectedHeadOid) {
  if (
    typeof expectedHeadOid !== 'string' ||
    !/^[0-9a-f]{40}$/i.test(expectedHeadOid)
  ) {
    return `invalid expected headRefOid in host context: ${expectedHeadOid}`;
  }
  let gitDirSt;
  try {
    gitDirSt = lstatSync(join(realPrClone, '.git'));
  } catch {
    return `prCloneDir is not a git checkout root (missing .git): ${realPrClone}`;
  }
  if (!gitDirSt.isDirectory()) {
    return `prCloneDir .git must be a directory (gitfile/worktree redirects refused): ${realPrClone}`;
  }
  const promisorErr = promisorLazyFetchHardeningError(realPrClone);
  if (promisorErr) {
    return `prCloneDir refused by promisor lazy-fetch hardening: ${promisorErr}`;
  }
  const gitBaseArgs = [
    ...GIT_HARDENING,
    '-c',
    'protocol.ext.allow=never',
    '-C',
    realPrClone,
  ];
  const gitSafeEnv = buildSafeGitEnv();
  const topRes = spawnSync(
    'git',
    [...gitBaseArgs, 'rev-parse', '--show-toplevel'],
    { encoding: 'utf8', env: gitSafeEnv, timeout: 5000 },
  );
  if (topRes.status !== 0) {
    return `prCloneDir is not a git checkout (${topRes.error?.code ?? topRes.status}): ${realPrClone}`;
  }
  let realTop;
  try {
    realTop = realpathSync(topRes.stdout.trim());
  } catch (error) {
    return `prCloneDir git toplevel unreadable (${error.code ?? 'ERR'}): ${realPrClone}`;
  }
  if (realTop !== realPrClone) {
    return `prCloneDir must be the git checkout root (resolved toplevel ${realTop} !== ${realPrClone})`;
  }
  const gitDirRes = spawnSync(
    'git',
    [...gitBaseArgs, 'rev-parse', '--absolute-git-dir'],
    { encoding: 'utf8', env: gitSafeEnv, timeout: 5000 },
  );
  if (gitDirRes.status !== 0) {
    return `prCloneDir git dir could not be resolved (${gitDirRes.error?.code ?? gitDirRes.status}): ${realPrClone}`;
  }
  let realGitDir;
  try {
    realGitDir = realpathSync(gitDirRes.stdout.trim());
  } catch (error) {
    return `prCloneDir git dir unreadable (${error.code ?? 'ERR'}): ${realPrClone}`;
  }
  if (realGitDir !== join(realPrClone, '.git')) {
    return `prCloneDir git dir must be inside the clone (resolved ${realGitDir} !== ${join(realPrClone, '.git')})`;
  }
  const headRes = spawnSync(
    'git',
    [...gitBaseArgs, 'rev-parse', '--verify', 'HEAD^{commit}'],
    { encoding: 'utf8', env: gitSafeEnv, timeout: 5000 },
  );
  if (headRes.status !== 0) {
    return `prCloneDir HEAD could not be resolved (${headRes.error?.code ?? headRes.status}): ${realPrClone}`;
  }
  const actualHead = headRes.stdout.trim();
  if (actualHead.toLowerCase() !== expectedHeadOid.toLowerCase()) {
    return `prCloneDir HEAD mismatch: expected ${expectedHeadOid}, got ${actualHead}`;
  }
  return null;
}

function hashGitBlob(buf, expectedOid) {
  const algo = expectedOid.length === 64 ? 'sha256' : 'sha1';
  return createHash(algo)
    .update(`blob ${buf.length}\0`)
    .update(buf)
    .digest('hex');
}

// prepare and run are separate invocations: a tracked-file edit between them
// keeps HEAD unchanged, so the launcher would execute code the record does not
// name. Re-check the tree at launch, excluding only this round's own artifact
// directory, which the host seeds inside the clone before launch. Runs after
// the shape/seccomp gates so their more specific refusals are not masked.
function verifyPrCloneClean(realPrClone, expectedHeadOid, excludeRel) {
  const gitSafeEnv = buildSafeGitEnv();
  let filterOverrides;
  try {
    filterOverrides = localFilterOverrides(realPrClone);
  } catch (error) {
    return `prCloneDir git filter configuration could not be neutralized at launch (${error.message}) — the execution record names ${expectedHeadOid}, so refuse to run code it does not name`;
  }
  // On case-sensitive Linux filesystems (where bwrap runs), a PR-written
  // core.ignoreCase=true in .git/config otherwise hides an untracked
  // case-variant file (e.g. `app.js` beside tracked `App.js`) from `status`.
  const linuxCaseHardening =
    process.platform === 'linux' ? ['-c', 'core.ignoreCase=false'] : [];
  const rawStatusArgs = gitStatusArgs(realPrClone);
  const statusCIdx = rawStatusArgs.indexOf('-C');
  const statusArgs =
    linuxCaseHardening.length > 0 && statusCIdx !== -1
      ? [
          ...rawStatusArgs.slice(0, statusCIdx),
          ...linuxCaseHardening,
          ...rawStatusArgs.slice(statusCIdx),
        ]
      : [...rawStatusArgs];
  if (typeof excludeRel === 'string' && excludeRel !== '') {
    statusArgs.push('--', `:(exclude,literal)${excludeRel}`);
  }
  const dirty = spawnSync('git', statusArgs, {
    encoding: 'utf8',
    env: gitSafeEnv,
    timeout: 10000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (dirty.status !== 0) {
    return `prCloneDir working tree status could not be read (${dirty.error?.code ?? dirty.status}): ${realPrClone}`;
  }
  if ((dirty.stdout ?? '').trim() !== '') {
    const shown = dirty.stdout.trim().split('\n').slice(0, 5).join(', ');
    return `prCloneDir working tree has uncommitted changes at launch (${shown}) — the execution record names ${expectedHeadOid}, so refuse to run code it does not name`;
  }
  // git status trusts the index, so an assume-unchanged or skip-worktree bit
  // set after prepare hides a tracked edit from the check above. Same rule as
  // prepare: only a plain cached 'H' entry exposes its worktree state.
  const flagged = spawnSync(
    'git',
    [...filterOverrides, ...GIT_HARDENING, '-C', realPrClone, 'ls-files', '-v'],
    {
      encoding: 'utf8',
      env: gitSafeEnv,
      timeout: 10000,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  if (flagged.status !== 0) {
    return `prCloneDir index flags could not be read (${flagged.error?.code ?? flagged.status}): ${realPrClone}`;
  }
  const opaque = (flagged.stdout ?? '')
    .split('\n')
    .filter((line) => line && !line.startsWith('H '));
  if (opaque.length > 0) {
    const shown = opaque.slice(0, 5).join(', ');
    return `prCloneDir tracked entries hide their worktree state at launch (${shown}) — the execution record names ${expectedHeadOid}, so refuse to run code it does not name`;
  }
  // Reuse prepare's ignore-source and attributes refusals: the clone is bound
  // read-write and reused, so an earlier round can write `.gitignore`,
  // `.git/info/exclude`, or `.git/info/attributes` to steer git.
  try {
    if (hasHostileInfoExclude(realPrClone)) {
      return `prCloneDir .git/info/exclude hides worktree state at launch — the execution record names ${expectedHeadOid}, so refuse to run code it does not name`;
    }
  } catch (error) {
    return `prCloneDir .git/info/exclude could not be validated at launch (${error.message}) — the execution record names ${expectedHeadOid}, so refuse to run code it does not name`;
  }
  try {
    if (hasHostileInfoAttributes(realPrClone)) {
      return `prCloneDir .git/info/attributes alters worktree comparison at launch — the execution record names ${expectedHeadOid}, so refuse to run code it does not name`;
    }
  } catch (error) {
    return `prCloneDir .git/info/attributes could not be validated at launch (${error.message}) — the execution record names ${expectedHeadOid}, so refuse to run code it does not name`;
  }
  const ignoreErr = untrackedIgnoreSourceError(realPrClone, { excludeRel });
  if (ignoreErr) {
    return `prCloneDir ignore source hides worktree state at launch (${ignoreErr}) — the execution record names ${expectedHeadOid}, so refuse to run code it does not name`;
  }
  // Never trust `.git/index` stat caches or git clean conversions (`* text=auto`,
  // `core.autocrlf`, `working-tree-encoding`, `ident`, `core.symlinks`,
  // `core.fileMode`): enumerate HEAD's tree directly and cryptographically hash
  // every tracked regular file and symlink on disk against its HEAD blob OID.
  const tree = spawnSync(
    'git',
    [...GIT_HARDENING, '-C', realPrClone, 'ls-tree', '-r', '-z', 'HEAD'],
    {
      encoding: 'utf8',
      env: gitSafeEnv,
      timeout: 30000,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (tree.status !== 0) {
    return `prCloneDir HEAD tree could not be enumerated (${tree.error?.code ?? tree.status}): ${realPrClone}`;
  }
  const suspects = [];
  for (const rec of (tree.stdout ?? '').split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab === -1) continue;
    const [mode, _type, oid] = rec.slice(0, tab).split(' ');
    const relPath = rec.slice(tab + 1);
    if (!relPath || !oid) continue;
    if (mode === '160000') continue;
    const absFile = join(realPrClone, relPath);
    let st;
    try {
      st = lstatSync(absFile);
    } catch {
      return `prCloneDir tracked content differs from HEAD at launch (missing: ${relPath}) — the execution record names ${expectedHeadOid}, so refuse to run code it does not name`;
    }
    if (mode === '120000') {
      if (!st.isSymbolicLink()) {
        return `prCloneDir tracked content differs from HEAD at launch (not a symlink: ${relPath}) — the execution record names ${expectedHeadOid}, so refuse to run code it does not name`;
      }
      const targetBuf = readlinkSync(absFile, 'buffer');
      if (hashGitBlob(targetBuf, oid) !== oid) {
        return `prCloneDir tracked content differs from HEAD at launch (symlink target mismatch: ${relPath}) — the execution record names ${expectedHeadOid}, so refuse to run code it does not name`;
      }
      continue;
    }
    if (mode !== '100644' && mode !== '100755') continue;
    if (st.isSymbolicLink() || !st.isFile()) {
      return `prCloneDir tracked content differs from HEAD at launch (not a regular file: ${relPath}) — the execution record names ${expectedHeadOid}, so refuse to run code it does not name`;
    }
    if (
      process.platform !== 'win32' &&
      ((st.mode & 0o111) !== 0) !== (mode === '100755')
    ) {
      return `prCloneDir tracked content differs from HEAD at launch (mode mismatch: ${relPath}) — the execution record names ${expectedHeadOid}, so refuse to run code it does not name`;
    }
    const rawBuf = readFileSync(absFile);
    if (hashGitBlob(rawBuf, oid) !== oid) {
      suspects.push({ relPath, oid, rawBuf });
    }
  }
  if (suspects.length > 0) {
    // Only tracked in-repo `.gitattributes` rules can legitimately alter disk
    // bytes relative to the HEAD blob (`ident: set` -> `$Id: <oid> $`, and
    // `eol: crlf` -> LF-to-CRLF checkout). Check both attributes in one call
    // with `GIT_HARDENING` (external attributesFile neutralized, info/attributes
    // already refused above).
    const attrs = spawnSync(
      'git',
      [
        ...GIT_HARDENING,
        '-C',
        realPrClone,
        'check-attr',
        '--stdin',
        '-z',
        'ident',
        'eol',
      ],
      {
        input: `${suspects.map((s) => s.relPath).join('\0')}\0`,
        encoding: 'utf8',
        env: gitSafeEnv,
        timeout: 15000,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    if (attrs.status !== 0) {
      return `prCloneDir tracked attributes could not be checked (${attrs.error?.code ?? attrs.status}): ${realPrClone}`;
    }
    const attrMap = new Map();
    const tokens = (attrs.stdout ?? '').split('\0');
    for (let i = 0; i + 2 < tokens.length; i += 3) {
      const p = tokens[i];
      const name = tokens[i + 1];
      const val = tokens[i + 2];
      if (!attrMap.has(p)) attrMap.set(p, {});
      attrMap.get(p)[name] = val;
    }
    for (const { relPath, oid, rawBuf } of suspects) {
      const fileAttrs = attrMap.get(relPath) ?? {};
      const identSet = fileAttrs.ident === 'set';
      const crlfEol = fileAttrs.eol === 'crlf';
      if (!identSet && !crlfEol) {
        return `prCloneDir tracked content differs from HEAD at launch (${relPath}) — the execution record names ${expectedHeadOid}, so refuse to run code it does not name`;
      }
      const blobRes = spawnSync(
        'git',
        [...GIT_HARDENING, '-C', realPrClone, 'cat-file', 'blob', oid],
        {
          encoding: 'buffer',
          env: gitSafeEnv,
          timeout: 10000,
          maxBuffer: 32 * 1024 * 1024,
        },
      );
      if (blobRes.status !== 0 || !Buffer.isBuffer(blobRes.stdout)) {
        return `prCloneDir HEAD blob could not be read for ${relPath}: ${realPrClone}`;
      }
      let expected = blobRes.stdout.toString('latin1');
      if (crlfEol) {
        expected = expected.replace(/(?<!\r)\n/g, '\r\n');
      }
      let actual = rawBuf.toString('latin1');
      if (identSet) {
        actual = actual.replaceAll(`$Id: ${oid} $`, '$Id$');
      }
      if (actual !== expected) {
        if (identSet) {
          return `prCloneDir ident-attributed file differs from HEAD at launch (${relPath}) — the execution record names ${expectedHeadOid}, so refuse to run code it does not name`;
        }
        return `prCloneDir tracked content differs from HEAD at launch (${relPath}) — the execution record names ${expectedHeadOid}, so refuse to run code it does not name`;
      }
    }
  }
  return null;
}

function killWorkerGroup(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already exited.
    }
  }
}

function revokeTokenFileDirect(tokenPath) {
  let st;
  try {
    st = lstatSync(tokenPath);
  } catch {
    return;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return;
  let data = {};
  try {
    const parsed = JSON.parse(readFileSync(tokenPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      data = parsed;
    }
  } catch {
    data = {};
  }
  if (data.revoked === true) return;
  data.revoked = true;
  data.revokedBy = 'verify-pr-bwrap-host';
  data.revokedAt = new Date().toISOString();
  try {
    writeAtomicPrivate(tokenPath, `${JSON.stringify(data, null, 2)}\n`);
  } catch {
    // Best-effort revocation; caller checks isTokenFileRevoked.
  }
}

function removeScratchTree(scratchDir, approvedRoots) {
  let st;
  try {
    st = lstatSync(scratchDir);
  } catch (error) {
    return error.code === 'ENOENT';
  }
  if (!isPathWithinApprovedRoots(scratchDir, approvedRoots)) return false;
  if (st.isSymbolicLink()) {
    // Never follow a symlinked scratchDir into an external target tree;
    // remove only the symlink entry itself.
    try {
      unlinkSync(scratchDir);
    } catch {
      return false;
    }
    return !existsSync(scratchDir);
  }
  if (!st.isDirectory()) {
    try {
      unlinkSync(scratchDir);
    } catch {
      return false;
    }
    return !existsSync(scratchDir);
  }
  const fdsDir = join(scratchDir, 'fds');
  if (existsSync(fdsDir)) {
    rmSync(fdsDir, { recursive: true, force: true });
  }
  const sockDir = join(scratchDir, 'proxy');
  if (existsSync(sockDir)) {
    rmSync(sockDir, { recursive: true, force: true });
  }
  try {
    rmdirSync(scratchDir);
  } catch {
    rmSync(scratchDir, { recursive: true, force: true });
  }
  return !existsSync(scratchDir);
}

/**
 * Orchestrates a complete host-owned Bubblewrap round for a
 * `trusted-shared-kernel` PR: validates host context & trust classification,
 * probes bwrap + seccomp, runs the sandboxed command with optional UDS model
 * proxy, reaps worker/scratch/token deterministically, writes launcher-owned
 * `execution-record.json` and post-teardown `boundary.json (mode: "bwrap")`,
 * and optionally invokes `verify-pr-check.mjs`.
 */
export async function runBwrapRound({
  contextPath,
  contextSha256,
  launcherDir,
  artifactDir,
  prCloneDir,
  trustedScriptsDir = null,
  approvedRoots = [],
  command,
  toolchainBinds = [],
  envVars = {},
  proxyOptions = null,
  timeoutSec = DEFAULT_TIMEOUT_SEC,
  bwrapBin = DEFAULT_BWRAP_BIN,
  prlimitBin = DEFAULT_PRLIMIT_BIN,
  requireSeccomp = true,
  maxNproc = DEFAULT_MAX_NPROC,
  maxFsizeBytes = DEFAULT_MAX_FSIZE_BYTES,
  fidelityProbePath = null,
  fidelityProbeSha256 = null,
  runChecker = false,
  verifyLivePid = true,
  runId = `bw-${randomBytes(6).toString('hex')}`,
  workCwd = '/work',
} = {}) {
  const errors = [];
  const result = {
    ok: false,
    runId,
    exitCode: null,
    timedOut: false,
    outputTruncated: false,
    stdout: '',
    stderr: '',
    probe: null,
    plan: null,
    executionRecordPath: null,
    executionRecordSha256: null,
    boundaryPath: null,
    checkerExitCode: null,
    checkerStdout: '',
    checkerStderr: '',
    errors,
  };

  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) {
    errors.push(`invalid runId: ${runId}`);
    return result;
  }
  if (typeof contextPath !== 'string' || !isAbsolute(contextPath)) {
    errors.push('contextPath must be an absolute path');
    return result;
  }
  if (typeof contextSha256 !== 'string' || !SHA256_RE.test(contextSha256)) {
    errors.push('contextSha256 must be a 64-hex sha256');
    return result;
  }
  if (typeof launcherDir !== 'string' || !isAbsolute(launcherDir)) {
    errors.push('launcherDir must be an absolute path');
    return result;
  }
  if (typeof artifactDir !== 'string' || !isAbsolute(artifactDir)) {
    errors.push('artifactDir must be an absolute path');
    return result;
  }
  if (typeof prCloneDir !== 'string' || !isAbsolute(prCloneDir)) {
    errors.push('prCloneDir must be an absolute path');
    return result;
  }

  for (const [label, dirPath, mustExist] of [
    ['launcherDir', launcherDir, false],
    ['artifactDir', artifactDir, false],
    ['prCloneDir', prCloneDir, true],
  ]) {
    const dirErr = validateDirNoSymlinkPrefix(dirPath, label, { mustExist });
    if (dirErr) {
      errors.push(dirErr);
      return result;
    }
  }

  const canonicalLauncher = resolve(launcherDir);
  const canonicalArtifact = resolve(artifactDir);
  const realPrClone = realpathSync(resolve(prCloneDir));

  if (
    canonicalLauncher === canonicalArtifact ||
    withinPrefix(canonicalArtifact, canonicalLauncher) ||
    withinPrefix(canonicalLauncher, canonicalArtifact) ||
    withinPrefix(realPrClone, canonicalLauncher) ||
    withinPrefix(canonicalLauncher, realPrClone)
  ) {
    errors.push(
      'launcherDir must not overlap or nest inside artifactDir or prCloneDir',
    );
    return result;
  }
  if (
    canonicalArtifact === realPrClone ||
    withinPrefix(canonicalArtifact, realPrClone)
  ) {
    errors.push(
      'artifactDir must not equal or contain prCloneDir (must be disjoint or a strict subdirectory of prCloneDir)',
    );
    return result;
  }

  if (proxyOptions?.keyFilePath) {
    let realKeyFile;
    try {
      realKeyFile = realpathSync(proxyOptions.keyFilePath);
    } catch (error) {
      errors.push(
        `--model-key-file unreadable (${error.code ?? 'ENOENT'}): ${proxyOptions.keyFilePath}`,
      );
      return result;
    }
    if (withinPrefix(realPrClone, realKeyFile)) {
      errors.push(
        `--model-key-file must live outside prCloneDir (sandbox-readable /work): ${realKeyFile}`,
      );
      return result;
    }
    if (withinPrefix(canonicalArtifact, realKeyFile)) {
      errors.push(
        `--model-key-file must live outside artifactDir (sandbox-readable): ${realKeyFile}`,
      );
      return result;
    }
    if (
      trustedScriptsDir !== null &&
      typeof trustedScriptsDir === 'string' &&
      isAbsolute(trustedScriptsDir)
    ) {
      let realTrustedForKey;
      try {
        realTrustedForKey = realpathSync(trustedScriptsDir);
        if (withinPrefix(realTrustedForKey, realKeyFile)) {
          errors.push(
            `--model-key-file must live outside trustedScriptsDir (sandbox-readable /trusted-scripts): ${realKeyFile}`,
          );
          return result;
        }
      } catch {
        // Directory validation occurs during launch plan construction.
      }
    }
    for (const tb of toolchainBinds) {
      if (!tb?.hostPath || !isAbsolute(tb.hostPath)) continue;
      let realTbForKey;
      try {
        realTbForKey = realpathSync(tb.hostPath);
        if (withinPrefix(realTbForKey, realKeyFile)) {
          errors.push(
            `--model-key-file must live outside toolchain bind ${tb.name ?? tb.hostPath} (sandbox-readable /opt): ${realKeyFile}`,
          );
          return result;
        }
      } catch {
        // Toolchain directory validation occurs during launch plan construction.
      }
    }
  }

  const ctxRead = readSingleLinkJsonFile(
    contextPath,
    'host context',
    MAX_HOST_CONTEXT_BYTES,
  );
  if (ctxRead.error) {
    errors.push(ctxRead.error);
    return result;
  }
  const realContext = realpathSync(contextPath);
  if (
    withinPrefix(canonicalArtifact, realContext) ||
    withinPrefix(realPrClone, realContext)
  ) {
    errors.push(
      'contextPath must live outside artifactDir and prCloneDir (host-held snapshot required)',
    );
    return result;
  }
  const actualCtxSha = createHash('sha256')
    .update(ctxRead.text, 'utf8')
    .digest('hex');
  if (actualCtxSha !== contextSha256) {
    errors.push(
      `contextPath sha256 mismatch: expected ${contextSha256}, got ${actualCtxSha}`,
    );
    return result;
  }
  const contextSnapshot = ctxRead.parsed;
  const tcCheck = checkTrustClassification(
    contextSnapshot.trustClassification,
    contextSnapshot.headRefOid,
  );
  if (tcCheck.errors.length > 0) {
    errors.push(`invalid trustClassification: ${tcCheck.errors.join('; ')}`);
    return result;
  }
  if (tcCheck.requiredExecutionClass !== 'trusted-shared-kernel') {
    errors.push(
      `bwrap backend refused: PR requires executionClass=${tcCheck.requiredExecutionClass} (prTrust=${contextSnapshot.trustClassification?.prTrust ?? 'unknown'}); never downgrading hardware-isolated PRs to bwrap`,
    );
    return result;
  }

  const artifactExcludeRel = withinPrefix(realPrClone, canonicalArtifact)
    ? canonicalArtifact
        .slice(realPrClone.length + 1)
        .split(sep)
        .join('/')
    : null;
  const headErr = verifyPrCloneHead(realPrClone, contextSnapshot.headRefOid);
  if (headErr) {
    errors.push(headErr);
    return result;
  }

  if (requireSeccomp !== true) {
    errors.push(
      'bwrap rounds require nested-CLONE_NEWUSER seccomp enforcement (refusing requireSeccomp=false)',
    );
    return result;
  }

  const cleanErr = verifyPrCloneClean(
    realPrClone,
    contextSnapshot.headRefOid,
    artifactExcludeRel,
  );
  if (cleanErr) {
    errors.push(cleanErr);
    return result;
  }

  // The container recipe scans the workspace for gitignored credential files
  // before running PR commands. bwrap mounts the same checkout read-write at
  // /work, so it needs the same scan from the trusted host copy.
  try {
    const credentialHits = scanIgnoredCredentials(realPrClone);
    if (credentialHits.length > 0) {
      errors.push(
        `prCloneDir carries credential-shaped ignored files readable by the sandbox at /work: ${credentialHits.slice(0, 5).join(', ')} — remove them before the round`,
      );
      return result;
    }
  } catch (error) {
    errors.push(`prCloneDir credential scan failed: ${error.message}`);
    return result;
  }

  // R15-2: refuse a caller-supplied --bwrap-bin / --prlimit-bin inside any
  // PR-writable or round-state root BEFORE probeBwrapCapabilities spawns it on
  // the host outside any namespace.
  for (const [flag, binPath] of [
    ['--bwrap-bin', bwrapBin],
    ['--prlimit-bin', prlimitBin],
  ]) {
    if (typeof binPath !== 'string' || binPath === '') continue;
    const rawResolved = isAbsolute(binPath) ? resolve(binPath) : null;
    let realBin = rawResolved;
    try {
      if (rawResolved) realBin = realpathSync(rawResolved);
    } catch {
      // Let probeBwrapCapabilities report missing/unreadable paths below.
    }
    for (const cand of [rawResolved, realBin]) {
      if (!cand) continue;
      if (
        withinPrefix(realPrClone, cand) ||
        withinPrefix(canonicalArtifact, cand) ||
        withinPrefix(canonicalLauncher, cand)
      ) {
        errors.push(
          `${flag} must live outside prCloneDir, artifactDir and launcherDir (PR-writable): ${cand}`,
        );
        return result;
      }
    }
  }

  // Companion review-threads snapshot bound by the host context (or per-context
  // / manual fallback when `reviewThreads` is absent). Captured once and
  // delivered read-only at `/review-threads.json` via --ro-bind-data.
  const rtResolved = resolveCompanionReviewThreads(
    realContext,
    contextSnapshot,
  );
  if (rtResolved.error) {
    errors.push(rtResolved.error);
    return result;
  }
  const reviewThreadsText = rtResolved.text;

  // R16-1 transform half: validate and bind an optional host-held fidelity
  // probe before launching the sandbox so `--run-checker` forwards its exact
  // bytes to `verify-pr-check.mjs` on extract-repack / differential rounds.
  let fidelityProbeText = null;
  let validatedFidelityProbeSha256 = null;
  if (fidelityProbePath !== null || fidelityProbeSha256 !== null) {
    const normalizedProbeSha =
      typeof fidelityProbeSha256 === 'string'
        ? fidelityProbeSha256.trim().toLowerCase()
        : '';
    if (
      typeof fidelityProbePath !== 'string' ||
      !isAbsolute(fidelityProbePath) ||
      !SHA256_RE.test(normalizedProbeSha)
    ) {
      errors.push(
        'fidelityProbePath (absolute path) and fidelityProbeSha256 (64-hex) must be supplied together',
      );
      return result;
    }
    const probeRead = readSingleLinkJsonFile(
      fidelityProbePath,
      'fidelity probe',
      MAX_HOST_CONTEXT_BYTES,
    );
    if (probeRead.error) {
      errors.push(probeRead.error);
      return result;
    }
    const realProbe = realpathSync(fidelityProbePath);
    if (
      withinPrefix(realPrClone, realProbe) ||
      withinPrefix(canonicalArtifact, realProbe)
    ) {
      errors.push(
        `fidelityProbePath must live outside prCloneDir and artifactDir (PR-writable): ${realProbe}`,
      );
      return result;
    }
    const actualProbeSha = createHash('sha256')
      .update(probeRead.text, 'utf8')
      .digest('hex');
    if (actualProbeSha !== normalizedProbeSha) {
      errors.push(
        `fidelityProbePath sha256 mismatch: expected ${normalizedProbeSha}, got ${actualProbeSha}`,
      );
      return result;
    }
    fidelityProbeText = probeRead.text;
    validatedFidelityProbeSha256 = actualProbeSha;
  }

  const probe = probeBwrapCapabilities({
    bwrapBin,
    prlimitBin,
    seccomp: true,
  });
  result.probe = probe;
  const selection = selectBackend({
    executionClass: 'trusted-shared-kernel',
    preferredBackend: 'bwrap',
    platform: probe.platform,
    arch: probe.arch,
    bwrapAvailable: probe.bwrapAvailable,
  });
  if (!probe.ok || !selection.backend) {
    errors.push(
      selection.error ?? `bwrap preflight failed: ${probe.reasons.join(', ')}`,
    );
    return result;
  }

  try {
    mkdirSync(canonicalLauncher, { recursive: true, mode: 0o700 });
    mkdirSync(canonicalArtifact, { recursive: true, mode: 0o700 });
  } catch (error) {
    errors.push(`dir-create-failed:${error.code ?? error.message}`);
    return result;
  }
  const realLauncher = realpathSync(canonicalLauncher);
  const realArtifact = realpathSync(canonicalArtifact);

  if (
    realLauncher === realArtifact ||
    withinPrefix(realArtifact, realLauncher) ||
    withinPrefix(realLauncher, realArtifact) ||
    withinPrefix(realPrClone, realLauncher) ||
    withinPrefix(realLauncher, realPrClone)
  ) {
    errors.push(
      'launcherDir must not overlap or nest inside artifactDir or prCloneDir',
    );
    return result;
  }

  if (realArtifact === realPrClone || withinPrefix(realArtifact, realPrClone)) {
    errors.push(
      'artifactDir must not equal or contain prCloneDir (must be disjoint or a strict subdirectory of prCloneDir)',
    );
    return result;
  }

  // Persist the digest-verified context bytes into a per-round unique file
  // inside this round's private launcherDir so `--run-checker` validates
  // against the exact snapshot the sandbox ran with even if the caller placed
  // `--context-out` at `<launcherDir>/context.json` and another round refreshes
  // it mid-run.
  const frozenContextPath = join(realLauncher, `context-${runId}.json`);
  if (resolve(frozenContextPath) === resolve(realContext)) {
    errors.push(
      `frozen context path collides with input contextPath: ${frozenContextPath}`,
    );
    return result;
  }
  try {
    writeAtomicPrivate(frozenContextPath, ctxRead.text);
  } catch (error) {
    errors.push(`frozen-context-write-failed:${error.code ?? error.message}`);
    return result;
  }

  const effectiveApprovedRoots = [
    realLauncher,
    ...approvedRoots.filter((r) => typeof r === 'string' && r.trim() !== ''),
  ];

  const scratchDir = join(realLauncher, 'scratch');
  const fdsDir = join(scratchDir, 'fds');
  const socketDir = proxyOptions ? join(scratchDir, 'proxy') : null;
  const proxySocketPath = socketDir ? join(socketDir, 'model.sock') : null;
  const tokenFile = join(realLauncher, 'proxy-token.json');
  const ownershipPath = join(realLauncher, 'ownership.json');

  const scratchSymlinkErr = validateDirNoSymlinkPrefix(
    scratchDir,
    'launcher scratch',
    { mustExist: false },
  );
  if (scratchSymlinkErr) {
    errors.push(scratchSymlinkErr);
    return result;
  }

  try {
    mkdirSync(fdsDir, { recursive: true, mode: 0o700 });
    if (socketDir) {
      mkdirSync(socketDir, { recursive: true, mode: 0o700 });
    }
  } catch (error) {
    removeScratchTree(scratchDir, effectiveApprovedRoots);
    errors.push(`scratch-create-failed:${error.code ?? error.message}`);
    return result;
  }

  let proxyServer = null;
  let proxyToken = null;
  const roundEnv = {
    ...envVars,
    QWEN_VERIFY_CONTEXT: GUEST_CONTEXT_PATH,
  };
  if (proxyOptions) {
    const sockLen = validateSocketPathLength(proxySocketPath);
    if (!sockLen.ok) {
      removeScratchTree(scratchDir, effectiveApprovedRoots);
      errors.push(`proxy-socket-path-invalid:${sockLen.reason}`);
      return result;
    }
    const token = randomBytes(24).toString('hex');
    proxyToken = token;
    const nonce = randomBytes(24).toString('hex');
    try {
      writeAtomicPrivate(
        tokenFile,
        `${JSON.stringify({ revoked: false, createdAt: new Date().toISOString() }, null, 2)}\n`,
      );
    } catch (error) {
      removeScratchTree(scratchDir, effectiveApprovedRoots);
      errors.push(`token-write-failed:${error.code ?? error.message}`);
      return result;
    }
    try {
      proxyServer = createModelProxy({
        baseUrl: proxyOptions.upstreamBaseUrl,
        apiKey: proxyOptions.apiKey,
        token,
        nonce,
        tokenFile,
        maxRequests: proxyOptions.maxRequests ?? 400,
      });
      await new Promise((resolveListen, rejectListen) => {
        proxyServer.once('error', rejectListen);
        proxyServer.listen(proxySocketPath, resolveListen);
      });
      chmodSync(proxySocketPath, 0o600);
    } catch (error) {
      if (proxyServer) {
        try {
          proxyServer.close();
        } catch {
          // Ignore close error.
        }
      }
      revokeTokenFileDirect(tokenFile);
      removeScratchTree(scratchDir, effectiveApprovedRoots);
      errors.push(`proxy-listen-failed:${error.code ?? error.message}`);
      return result;
    }
    roundEnv.QWEN_VERIFY_PROXY_SOCKET = '/proxy/model.sock';
    roundEnv.QWEN_VERIFY_PROXY_TOKEN = token;
    // The shipped provider reads OPENAI_BASE_URL; without it the CLI has no
    // route to the proxy at all, since it speaks HTTP and the proxy is a UDS.
    // The path must be the upstream's own base path: the proxy relays exactly
    // one path, so a hardcoded `/v1` is refused for a prefixed upstream.
    roundEnv.OPENAI_BASE_URL = formatLocalBaseUrl(
      '127.0.0.1',
      PROXY_BRIDGE_PORT,
      normalizeBasePath(new URL(proxyOptions.upstreamBaseUrl).pathname),
    );
  } else {
    try {
      writeAtomicPrivate(
        tokenFile,
        `${JSON.stringify({ revoked: false, scope: 'no-proxy', createdAt: new Date().toISOString() }, null, 2)}\n`,
      );
    } catch (error) {
      removeScratchTree(scratchDir, effectiveApprovedRoots);
      errors.push(`token-write-failed:${error.code ?? error.message}`);
      return result;
    }
  }

  const seccompBpf = requireSeccomp
    ? buildNestedUsernsSeccompBpf(probe.arch)
    : null;
  let plan;
  try {
    plan = buildBwrapLaunchPlan({
      runId,
      bwrapPath: probe.bwrapPath,
      prCloneDir: realPrClone,
      artifactDir: realArtifact,
      trustedScriptsDir,
      toolchainBinds,
      proxySocketDir: socketDir,
      envVars: roundEnv,
      command,
      seccompBpf,
      prlimitPath: probe.prlimitPath,
      maxNproc,
      maxFsizeBytes,
      workCwd,
      contextFile: realContext,
      contextContent: ctxRead.text,
      reviewThreadsContent: reviewThreadsText,
      proxyBridgePort: proxyOptions ? PROXY_BRIDGE_PORT : null,
      guestApiKey: proxyToken,
      guestNodePath:
        toolchainBinds.find((tc) => tc?.name === 'node') !== undefined
          ? '/opt/node/bin/node'
          : 'node',
    });
    result.plan = {
      runId: plan.runId,
      launchPolicyDigest: plan.launchPolicyDigest,
      policySummary: plan.policySummary,
      artifactGuestPath: plan.artifactGuestPath,
    };
  } catch (error) {
    if (proxyServer) {
      await new Promise((r) => proxyServer.close(() => r()));
    }
    revokeTokenFileDirect(tokenFile);
    removeScratchTree(scratchDir, effectiveApprovedRoots);
    errors.push(`launch-plan-refused:${error.message}`);
    return result;
  }

  // The explicit key checks above enumerate the caller-supplied mounts only.
  // The plan also binds system roots read-only, and a key under one of those is
  // still readable by the same uid inside the sandbox, where per-round proxy
  // token revocation cannot reach it. Refuse against the final mount sources.
  if (proxyOptions?.keyFilePath) {
    const mountedRoots = bindSourceRoots(plan.argv);
    const realKey = realpathSync(proxyOptions.keyFilePath);
    const hit = mountedRoots.find((root) => withinPrefix(root, realKey));
    if (hit) {
      if (proxyServer) {
        await new Promise((r) => proxyServer.close(() => r()));
      }
      revokeTokenFileDirect(tokenFile);
      removeScratchTree(scratchDir, effectiveApprovedRoots);
      errors.push(
        `--model-key-file must live outside every sandbox mount source (readable inside the sandbox): ${realKey} is under ${hit}`,
      );
      return result;
    }
  }

  const trustedInputDigest = sha256Json({
    contextSha256,
    bwrapPath: probe.bwrapPath,
    bwrapVersion: probe.bwrapVersion,
    launchPolicyDigest: plan.launchPolicyDigest,
  });

  // A marker left by an earlier round, or committed by the PR itself, would
  // certify a workload that never ran. Only this round's sandbox may create it.
  const hostMarkerPath = join(realArtifact, ROUND_START_MARKER);
  try {
    const markerSt = lstatSync(hostMarkerPath);
    if (markerSt.isFile() || markerSt.isSymbolicLink()) {
      unlinkSync(hostMarkerPath);
    }
  } catch {
    // Absent is the expected state.
  }

  const openFds = [];
  const startedAt = new Date().toISOString();
  let endedAt = startedAt;
  let workerPid = null;
  let workerExe = probe.bwrapPath;
  let timedOut = false;
  let outputTruncated = false;
  let spawnError = false;
  let ownershipWritten = false;
  let exitCode = null;
  const stdoutChunks = [];
  const stderrChunks = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;

  try {
    const stdio = ['ignore', 'pipe', 'pipe'];
    for (const desc of plan.fdDescriptors) {
      const fpath = join(fdsDir, desc.filename);
      writeFileSync(fpath, desc.content, { mode: 0o600 });
      const fd = openSync(fpath, 'r');
      openFds.push(fd);
      stdio.push(fd);
    }

    const child = spawn(plan.bwrapPath, plan.argv, {
      env: plan.env,
      stdio,
      detached: true,
    });
    workerPid = child.pid ?? null;

    // Close parent copies of helper fds immediately after fork/exec handoff.
    for (const fd of openFds.splice(0)) {
      closeSync(fd);
    }

    // Attach drain and exit listeners BEFORE writing ownership so a write
    // failure (e.g. ENOSPC or single-link guard) still kills and reaps the
    // spawned child cleanly without leaking handles or scratch files.
    child.stdout.on('data', (chunk) => {
      if (stdoutBytes + chunk.length > MAX_CAPTURE_BYTES) {
        outputTruncated = true;
        const remain = Math.max(0, MAX_CAPTURE_BYTES - stdoutBytes);
        if (remain > 0) {
          stdoutChunks.push(chunk.subarray(0, remain));
          stdoutBytes += remain;
        }
        return;
      }
      stdoutChunks.push(chunk);
      stdoutBytes += chunk.length;
    });
    child.stderr.on('data', (chunk) => {
      if (stderrBytes + chunk.length > MAX_CAPTURE_BYTES) {
        outputTruncated = true;
        const remain = Math.max(0, MAX_CAPTURE_BYTES - stderrBytes);
        if (remain > 0) {
          stderrChunks.push(chunk.subarray(0, remain));
          stderrBytes += remain;
        }
        return;
      }
      stderrChunks.push(chunk);
      stderrBytes += chunk.length;
    });

    const exitPromise = new Promise((resolveExit) => {
      child.once('error', (err) => {
        spawnError = true;
        errors.push(`bwrap-spawn-error:${err.code ?? err.message}`);
        resolveExit(-1);
      });
      child.once('close', (code) => {
        resolveExit(code ?? -1);
      });
    });

    let ownershipFailed = false;
    if (workerPid !== null) {
      try {
        writeOwnershipRecord(ownershipPath, {
          runId,
          backend: 'bwrap',
          worker: {
            pid: workerPid,
            expectedExeTokens: [basename(probe.bwrapPath)],
            processGroupId: workerPid,
          },
          socketPaths: proxySocketPath ? [proxySocketPath] : [],
          socketDir: socketDir ?? undefined,
          tokenFile,
        });
        ownershipWritten = true;
      } catch (error) {
        ownershipFailed = true;
        spawnError = true;
        errors.push(`ownership-write-failed:${error.code ?? error.message}`);
        killWorkerGroup(workerPid);
      }
    }

    let timer = null;
    if (!ownershipFailed && Number.isFinite(timeoutSec) && timeoutSec > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killWorkerGroup(workerPid);
      }, timeoutSec * 1000);
      timer.unref();
    }

    if (ownershipFailed) {
      let killFailsafe = null;
      exitCode = await Promise.race([
        exitPromise,
        new Promise((resolveTimeout) => {
          killFailsafe = setTimeout(() => {
            killWorkerGroup(workerPid);
            resolveTimeout(-1);
          }, 5000);
          killFailsafe.unref();
        }),
      ]);
      if (killFailsafe) clearTimeout(killFailsafe);
    } else {
      exitCode = await exitPromise;
    }
    if (timer) clearTimeout(timer);
    endedAt = new Date().toISOString();
  } catch (error) {
    spawnError = true;
    errors.push(`bwrap-launch-failed:${error.code ?? error.message}`);
    killWorkerGroup(workerPid);
    endedAt = new Date().toISOString();
  } finally {
    for (const fd of openFds.splice(0)) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
    if (proxyServer) {
      if (typeof proxyServer.closeAllConnections === 'function') {
        proxyServer.closeAllConnections();
      }
      await new Promise((r) => proxyServer.close(() => r()));
    }
  }

  result.exitCode = exitCode;
  result.timedOut = timedOut;
  result.outputTruncated = outputTruncated;
  result.stdout = Buffer.concat(stdoutChunks).toString('utf8');
  result.stderr = Buffer.concat(stderrChunks).toString('utf8');

  let reapReport = { status: 'failed', errors: ['ownership-not-written'] };
  if (ownershipWritten && existsSync(ownershipPath)) {
    reapReport = reapOwnership(ownershipPath, {
      approvedRoots: effectiveApprovedRoots,
    });
  } else {
    killWorkerGroup(workerPid);
    revokeTokenFileDirect(tokenFile);
  }
  const scratchRemoved = removeScratchTree(scratchDir, effectiveApprovedRoots);
  const workerAlive =
    Number.isInteger(workerPid) && workerPid > 1
      ? inspectPidState(workerPid).alive
      : false;
  const tokenRevoked = isTokenFileRevoked(tokenFile);
  const diskDestroyed = scratchRemoved;
  const teardownStatus =
    reapReport.status === 'reaped' &&
    diskDestroyed &&
    tokenRevoked &&
    !workerAlive
      ? 'destroyed'
      : 'failed';
  if (teardownStatus !== 'destroyed' && Array.isArray(reapReport.errors)) {
    errors.push(...reapReport.errors);
  }
  const destroyedAt = new Date().toISOString();

  // Positive evidence the workload was reached: bwrap's own mount-setup failure
  // and a command that never resolved both leave the marker absent, while a
  // command that ran and returned non-zero leaves it present.
  // lstat guards only the leaf. Whether the round can also redirect an
  // intermediate component depends on the mount layout: with the artifact
  // directory inside the /work bind it is a plain directory the round can
  // replace with a symlink, and both the read and the unlink then follow it
  // to a host path of its choosing. Require the marker to resolve to exactly
  // the path this round created before touching it. An earlier revision
  // withdrew this guard after one fixture failed to reproduce the swap; that
  // was a fixture limitation, not a proof of unreachability, and an
  // independent A/B showed the withdrawal deletes a host file.
  let workloadStarted = false;
  let markerResolves = false;
  try {
    markerResolves =
      realpathSync(hostMarkerPath) === join(realArtifact, ROUND_START_MARKER);
  } catch {
    markerResolves = false;
  }
  if (markerResolves) {
    try {
      workloadStarted = lstatSync(hostMarkerPath).isFile();
    } catch {
      workloadStarted = false;
    }
    try {
      unlinkSync(hostMarkerPath);
    } catch {
      // Already absent.
    }
  }

  let outputStatus = 'complete';
  if (timedOut) outputStatus = 'timeout';
  else if (outputTruncated) outputStatus = 'truncated';
  else if (spawnError) outputStatus = 'failed';
  else if (!workloadStarted) outputStatus = 'failed';
  if (!workloadStarted && !timedOut && !outputTruncated && !spawnError) {
    errors.push(
      'sandbox workload never started: no round-start marker was written, so bwrap failed before the verification command ran (or the command could not be executed)',
    );
  }

  // R1-5: re-validate artifactDir after the untrusted sandbox exits so a
  // sandbox command inside /work cannot replace artifactDir with a symlink
  // pointing into host $HOME or another unmounted directory.
  const postArtifactErr = validateDirNoSymlinkPrefix(
    artifactDir,
    'artifactDir (post-round)',
    { mustExist: true },
  );
  let postRealArtifact = null;
  if (!postArtifactErr) {
    try {
      postRealArtifact = realpathSync(artifactDir);
    } catch (error) {
      errors.push(
        `artifactDir (post-round) realpath failed (${error.code ?? 'ERR'}): ${artifactDir}`,
      );
    }
  } else {
    errors.push(postArtifactErr);
  }
  const artifactPathIntact =
    postArtifactErr === null && postRealArtifact === realArtifact;
  if (!postArtifactErr && postRealArtifact !== realArtifact) {
    errors.push(
      `artifactDir realpath changed during round (pre=${realArtifact}, post=${postRealArtifact})`,
    );
  }

  const record = buildExecutionRecord({
    contextSnapshot,
    contextSha256,
    runId,
    backend: 'bwrap',
    backendVersion: probe.bwrapVersion,
    platform: `${probe.platform}-${probe.arch}`,
    startedAt,
    endedAt,
    destroyedAt,
    outputStatus: artifactPathIntact ? outputStatus : 'failed',
    teardownStatus,
    diskDestroyed,
    tokenRevoked,
    launchPolicyDigest: plan.launchPolicyDigest,
    trustedInputDigest,
    supervisorPid: process.pid,
    workerPid,
    workerExe,
    workerExitEvidence: workerAlive ? 'alive' : 'absent',
    commandExitCode: exitCode,
    bwrapIsolation: {
      namespacesUnshared: probe.namespacesUnshared,
      minimalRoot: true,
      credentialFreeEnv: true,
      seccompNestedUsernsBlocked: probe.seccompNestedUsernsBlocked,
      resourceBudgetMode: probe.resourceBudgetMode,
    },
  });

  if (!artifactPathIntact || !workloadStarted) {
    // Remove any sandbox-authored boundary.json so a failed/drifted round
    // never leaves a guest-forged boundary declaration behind. A round whose
    // workload never started is refused here too: no boundary declaration may
    // certify a sandbox that never ran the verification command.
    // R6-2 (fix-induced): ALWAYS resolve via realpathSync to catch both
    // leaf AND intermediate symlink components; only unlink if the fully
    // resolved path is within approved roots.
    const cleanupRoots = [
      realLauncher,
      realPrClone,
      ...approvedRoots.filter((r) => typeof r === 'string' && r.trim() !== ''),
    ];
    let safeGuestBoundary = null;
    try {
      const realCurrent = realpathSync(canonicalArtifact);
      // isPathWithinApprovedRoots excludes equality, so a standalone
      // --artifact-dir is under no root and its guest-forged boundary would
      // survive. Accept the round own resolved artifact dir explicitly.
      if (
        realCurrent === realArtifact ||
        isPathWithinApprovedRoots(realCurrent, cleanupRoots)
      ) {
        safeGuestBoundary = join(realCurrent, 'boundary.json');
      }
    } catch {
      // realpath failed (broken/dangling symlink) — try readlink for leaf
      try {
        const artSt = lstatSync(canonicalArtifact);
        if (artSt.isSymbolicLink()) {
          const target = readlinkSync(canonicalArtifact);
          const resolved = resolve(dirname(canonicalArtifact), target);
          const realResolved = realpathSync(resolved);
          if (isPathWithinApprovedRoots(realResolved, cleanupRoots)) {
            safeGuestBoundary = join(realResolved, 'boundary.json');
          }
        }
      } catch {
        // Unreadable — skip cleanup (fail-closed: don't touch host).
      }
    }
    if (safeGuestBoundary) {
      try {
        const gbSt = lstatSync(safeGuestBoundary);
        if (gbSt.isFile() || gbSt.isSymbolicLink()) {
          unlinkSync(safeGuestBoundary);
        }
      } catch {
        // Absent or unreadable guest boundary is fine.
      }
    }
    const recordText = `${JSON.stringify(record, null, 2)}\n`;
    const recordPath = join(realLauncher, 'execution-record.json');
    writeFileSync(recordPath, recordText, { mode: 0o600 });
    result.executionRecordPath = recordPath;
    result.executionRecordSha256 = createHash('sha256')
      .update(recordText, 'utf8')
      .digest('hex');
    return result;
  }

  const finalized = writeExecutionRecordAndBoundary({
    record,
    launcherDir: realLauncher,
    artifactDir: postRealArtifact,
    verifyLivePid,
  });
  result.executionRecordPath = finalized.executionRecordPath;
  result.executionRecordSha256 = finalized.executionRecordSha256;
  result.boundaryPath = finalized.boundaryPath;

  if (!finalized.ok) {
    errors.push(...finalized.errors);
    return result;
  }

  if (runChecker) {
    // The sandbox ran with the bound review snapshot, so the checker deciding
    // the publish verdict must read the same bytes. Without them a merge-ready
    // round is refused for a missing --review-threads binding it was never
    // handed, even though the launcher validated and delivered that snapshot.
    let reviewArgs = [];
    if (reviewThreadsText !== null) {
      const frozenReviewPath = join(
        realLauncher,
        `review-threads-${runId}.json`,
      );
      try {
        writeAtomicPrivate(frozenReviewPath, reviewThreadsText);
      } catch (error) {
        errors.push(
          `frozen-review-write-failed:${error.code ?? error.message}`,
        );
        return result;
      }
      reviewArgs = [
        '--review-threads',
        frozenReviewPath,
        '--review-threads-sha256',
        createHash('sha256').update(reviewThreadsText, 'utf8').digest('hex'),
      ];
    }
    let fidelityProbeArgs = [];
    if (fidelityProbeText !== null && validatedFidelityProbeSha256 !== null) {
      const frozenProbePath = join(
        realLauncher,
        `fidelity-probe-${runId}.json`,
      );
      try {
        writeAtomicPrivate(frozenProbePath, fidelityProbeText);
      } catch (error) {
        errors.push(
          `frozen-fidelity-probe-write-failed:${error.code ?? error.message}`,
        );
        return result;
      }
      fidelityProbeArgs = [
        '--fidelity-probe',
        frozenProbePath,
        '--fidelity-probe-sha256',
        validatedFidelityProbeSha256,
      ];
    }
    const checkerArgs = [
      CHECK_SCRIPT,
      '--context',
      frozenContextPath,
      '--context-sha256',
      contextSha256,
      ...(withinPrefix(realPrClone, realArtifact)
        ? ['--context-root', realPrClone]
        : []),
      '--execution-record',
      finalized.executionRecordPath,
      '--execution-record-sha256',
      finalized.executionRecordSha256,
      ...reviewArgs,
      ...fidelityProbeArgs,
      realArtifact,
    ];
    const checkRes = spawnSync(process.execPath, checkerArgs, {
      encoding: 'utf8',
      timeout: 30000,
    });
    result.checkerExitCode = checkRes.status;
    result.checkerStdout = checkRes.stdout ?? '';
    result.checkerStderr = checkRes.stderr ?? '';
    if (checkRes.status !== 0) {
      errors.push(`verify-pr-check-failed:${checkRes.status}`);
      return result;
    }
  }

  result.ok = errors.length === 0;
  return result;
}

function parseToolchainSpec(spec) {
  const idx = spec.lastIndexOf(':');
  if (idx <= 0 || idx === spec.length - 1) {
    return {
      error: `--toolchain requires <host-dir>:<name> (got ${JSON.stringify(spec)})`,
    };
  }
  const hostPath = spec.slice(0, idx);
  const name = spec.slice(idx + 1);
  if (!hostPath.startsWith('/')) {
    return {
      error: `--toolchain host-dir must be a POSIX absolute path starting with "/" (got ${JSON.stringify(hostPath)})`,
    };
  }
  return { hostPath, name };
}

function parsePositiveInt(flag, raw) {
  if (!raw || !/^[1-9]\d*$/.test(raw)) {
    return { error: `${flag} requires a positive integer` };
  }
  return { value: Number(raw) };
}

async function main(argv) {
  const sepIndexForHelp = argv.indexOf('--');
  const headArgs =
    sepIndexForHelp === -1 ? argv : argv.slice(0, sepIndexForHelp);
  if (
    argv.length === 0 ||
    headArgs.includes('--help') ||
    headArgs.includes('-h')
  ) {
    process.stdout.write(HELP);
    return 0;
  }

  if (argv[0] === '--preflight' || argv[0] === 'preflight') {
    let bwrapBin = DEFAULT_BWRAP_BIN;
    let seccomp = true;
    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i];
      if (arg === '--bwrap-bin') {
        const val = argv[++i];
        if (!val || val.startsWith('--')) {
          process.stderr.write(
            'verify-pr bwrap: --bwrap-bin requires a path\n',
          );
          return 2;
        }
        bwrapBin = val;
      } else if (arg === '--no-seccomp') {
        seccomp = false;
      } else {
        process.stderr.write(`verify-pr bwrap: unknown option ${arg}\n`);
        return 2;
      }
    }
    const caps = probeBwrapCapabilities({ bwrapBin, seccomp });
    process.stdout.write(`${JSON.stringify(caps, null, 2)}\n`);
    return caps.ok ? 0 : 1;
  }

  if (argv[0] !== 'run') {
    process.stderr.write(`verify-pr bwrap: unknown subcommand ${argv[0]}\n`);
    return 2;
  }

  const sepIdx = argv.indexOf('--');
  if (sepIdx === -1 || sepIdx === argv.length - 1) {
    process.stderr.write(
      'verify-pr bwrap run: expected `-- <cmd> [args...]`\n',
    );
    return 2;
  }
  const flagArgs = argv.slice(1, sepIdx);
  const command = argv.slice(sepIdx + 1);

  const opts = {
    contextPath: null,
    contextSha256: null,
    launcherDir: null,
    artifactDir: null,
    prCloneDir: null,
    trustedScriptsDir: null,
    toolchainBinds: [],
    modelUpstream: null,
    modelKeyFile: null,
    modelMaxRequests: 400,
    timeoutSec: DEFAULT_TIMEOUT_SEC,
    maxNproc: DEFAULT_MAX_NPROC,
    maxFsizeBytes: DEFAULT_MAX_FSIZE_BYTES,
    bwrapBin: DEFAULT_BWRAP_BIN,
    requireSeccomp: true,
    fidelityProbePath: null,
    fidelityProbeSha256: null,
    runChecker: false,
  };

  for (let i = 0; i < flagArgs.length; i += 1) {
    const arg = flagArgs[i];
    const takeVal = () => {
      const val = flagArgs[++i];
      if (!val || val.startsWith('--')) {
        process.stderr.write(`verify-pr bwrap run: ${arg} requires a value\n`);
        return null;
      }
      return val;
    };
    if (arg === '--context') {
      const v = takeVal();
      if (!v) return 2;
      opts.contextPath = v;
    } else if (arg === '--context-sha256') {
      const v = takeVal();
      if (!v) return 2;
      opts.contextSha256 = v;
    } else if (arg === '--launcher-dir') {
      const v = takeVal();
      if (!v) return 2;
      opts.launcherDir = v;
    } else if (arg === '--artifact-dir') {
      const v = takeVal();
      if (!v) return 2;
      opts.artifactDir = v;
    } else if (arg === '--pr-clone') {
      const v = takeVal();
      if (!v) return 2;
      opts.prCloneDir = v;
    } else if (arg === '--trusted-scripts') {
      const v = takeVal();
      if (!v) return 2;
      opts.trustedScriptsDir = v;
    } else if (arg === '--toolchain') {
      const v = takeVal();
      if (!v) return 2;
      const parsed = parseToolchainSpec(v);
      if (parsed.error) {
        process.stderr.write(`verify-pr bwrap run: ${parsed.error}\n`);
        return 2;
      }
      opts.toolchainBinds.push(parsed);
    } else if (arg === '--timeout-sec') {
      const v = takeVal();
      if (!v) return 2;
      const parsed = parsePositiveInt(arg, v);
      if (parsed.error) {
        process.stderr.write(`verify-pr bwrap run: ${parsed.error}\n`);
        return 2;
      }
      opts.timeoutSec = parsed.value;
    } else if (arg === '--max-nproc') {
      const v = takeVal();
      if (!v) return 2;
      const parsed = parsePositiveInt(arg, v);
      if (parsed.error) {
        process.stderr.write(`verify-pr bwrap run: ${parsed.error}\n`);
        return 2;
      }
      opts.maxNproc = parsed.value;
    } else if (arg === '--max-fsize-mb') {
      const v = takeVal();
      if (!v) return 2;
      const parsed = parsePositiveInt(arg, v);
      if (parsed.error) {
        process.stderr.write(`verify-pr bwrap run: ${parsed.error}\n`);
        return 2;
      }
      opts.maxFsizeBytes = parsed.value * 1024 * 1024;
    } else if (arg === '--bwrap-bin') {
      const v = takeVal();
      if (!v) return 2;
      opts.bwrapBin = v;
    } else if (arg === '--model-upstream') {
      const v = takeVal();
      if (!v) return 2;
      opts.modelUpstream = v;
    } else if (arg === '--model-key-file') {
      const v = takeVal();
      if (!v) return 2;
      opts.modelKeyFile = v;
    } else if (arg === '--model-max-requests') {
      const v = takeVal();
      if (!v) return 2;
      const parsed = parsePositiveInt(arg, v);
      if (parsed.error) {
        process.stderr.write(`verify-pr bwrap run: ${parsed.error}\n`);
        return 2;
      }
      opts.modelMaxRequests = parsed.value;
    } else if (arg === '--fidelity-probe') {
      const v = takeVal();
      if (!v) return 2;
      opts.fidelityProbePath = v;
    } else if (arg === '--fidelity-probe-sha256') {
      const v = takeVal();
      if (!v) return 2;
      opts.fidelityProbeSha256 = v.trim().toLowerCase();
    } else if (arg === '--run-checker') {
      opts.runChecker = true;
    } else {
      process.stderr.write(`verify-pr bwrap run: unknown option ${arg}\n`);
      return 2;
    }
  }

  for (const required of [
    ['--context', opts.contextPath],
    ['--context-sha256', opts.contextSha256],
    ['--launcher-dir', opts.launcherDir],
    ['--artifact-dir', opts.artifactDir],
    ['--pr-clone', opts.prCloneDir],
  ]) {
    if (!required[1]) {
      process.stderr.write(`verify-pr bwrap run: ${required[0]} is required\n`);
      return 2;
    }
  }

  if (opts.fidelityProbePath !== null || opts.fidelityProbeSha256 !== null) {
    if (!opts.fidelityProbePath || !opts.fidelityProbeSha256) {
      process.stderr.write(
        'verify-pr bwrap run: --fidelity-probe and --fidelity-probe-sha256 must be supplied together\n',
      );
      return 2;
    }
    if (!SHA256_RE.test(opts.fidelityProbeSha256)) {
      process.stderr.write(
        'verify-pr bwrap run: --fidelity-probe-sha256 must be a 64-hex sha256\n',
      );
      return 2;
    }
  }

  let proxyOptions = null;
  if (opts.modelUpstream !== null || opts.modelKeyFile !== null) {
    if (!opts.modelUpstream || !opts.modelKeyFile) {
      process.stderr.write(
        'verify-pr bwrap run: --model-upstream and --model-key-file must be supplied together\n',
      );
      return 2;
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(opts.modelUpstream);
    } catch {
      process.stderr.write(
        `verify-pr bwrap run: invalid --model-upstream URL: ${opts.modelUpstream}\n`,
      );
      return 2;
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      process.stderr.write(
        'verify-pr bwrap run: --model-upstream must use http: or https:\n',
      );
      return 2;
    }
    const keyRead = readSingleLinkKeyFile(opts.modelKeyFile);
    if (keyRead.error) {
      process.stderr.write(`verify-pr bwrap run: ${keyRead.error}\n`);
      return 2;
    }
    const resolvedCloneForKey = (() => {
      try {
        return realpathSync(opts.prCloneDir);
      } catch {
        return resolve(opts.prCloneDir);
      }
    })();
    const resolvedArtForKey = (() => {
      try {
        return realpathSync(opts.artifactDir);
      } catch {
        return resolve(opts.artifactDir);
      }
    })();
    if (withinPrefix(resolvedCloneForKey, keyRead.realPath)) {
      process.stderr.write(
        `verify-pr bwrap run: --model-key-file must live outside prCloneDir (${resolvedCloneForKey})\n`,
      );
      return 2;
    }
    if (withinPrefix(resolvedArtForKey, keyRead.realPath)) {
      process.stderr.write(
        `verify-pr bwrap run: --model-key-file must live outside artifactDir (${resolvedArtForKey})\n`,
      );
      return 2;
    }
    if (opts.trustedScriptsDir) {
      const resolvedTrustedForKey = (() => {
        try {
          return realpathSync(opts.trustedScriptsDir);
        } catch {
          return resolve(opts.trustedScriptsDir);
        }
      })();
      if (withinPrefix(resolvedTrustedForKey, keyRead.realPath)) {
        process.stderr.write(
          `verify-pr bwrap run: --model-key-file must live outside trustedScriptsDir (${resolvedTrustedForKey})\n`,
        );
        return 2;
      }
    }
    for (const tb of opts.toolchainBinds) {
      const resolvedTbForKey = (() => {
        try {
          return realpathSync(tb.hostPath);
        } catch {
          return resolve(tb.hostPath);
        }
      })();
      if (withinPrefix(resolvedTbForKey, keyRead.realPath)) {
        process.stderr.write(
          `verify-pr bwrap run: --model-key-file must live outside toolchain bind ${tb.name} (${resolvedTbForKey})\n`,
        );
        return 2;
      }
    }
    proxyOptions = {
      upstreamBaseUrl: opts.modelUpstream,
      apiKey: keyRead.value,
      keyFilePath: keyRead.realPath,
      maxRequests: opts.modelMaxRequests,
    };
  }

  // R15-2: also enforce at the CLI boundary before invoking runBwrapRound so a
  // PR-shipped --bwrap-bin inside prCloneDir/artifactDir/launcherDir exits 2
  // immediately without ever touching the binary.
  if (opts.bwrapBin) {
    const resolveForBin = (p) => {
      try {
        return realpathSync(p);
      } catch {
        return resolve(p);
      }
    };
    const binCandidates = [
      resolve(opts.bwrapBin),
      resolveForBin(opts.bwrapBin),
    ];
    const forbiddenRoots = [
      resolveForBin(opts.prCloneDir),
      resolveForBin(opts.artifactDir),
      resolveForBin(opts.launcherDir),
    ];
    for (const cand of binCandidates) {
      if (forbiddenRoots.some((r) => withinPrefix(r, cand))) {
        process.stderr.write(
          `verify-pr bwrap run: --bwrap-bin must live outside prCloneDir, artifactDir and launcherDir (PR-writable): ${cand}\n`,
        );
        return 2;
      }
    }
  }

  const out = await runBwrapRound({
    contextPath: opts.contextPath,
    contextSha256: opts.contextSha256,
    launcherDir: opts.launcherDir,
    artifactDir: opts.artifactDir,
    prCloneDir: opts.prCloneDir,
    trustedScriptsDir: opts.trustedScriptsDir,
    toolchainBinds: opts.toolchainBinds,
    proxyOptions,
    timeoutSec: opts.timeoutSec,
    maxNproc: opts.maxNproc,
    maxFsizeBytes: opts.maxFsizeBytes,
    bwrapBin: opts.bwrapBin,
    requireSeccomp: opts.requireSeccomp,
    fidelityProbePath: opts.fidelityProbePath,
    fidelityProbeSha256: opts.fidelityProbeSha256,
    runChecker: opts.runChecker,
    command,
  });
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  return out.ok ? 0 : 1;
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`verify-pr bwrap: ${error.message}\n`);
      process.exitCode = 1;
    },
  );
}
