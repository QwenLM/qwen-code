/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bindSourceRoots,
  buildBwrapLaunchPlan,
  buildNestedUsernsSeccompBpf,
  EXEC_HELPER_GUEST_PATH,
  GUEST_CONTEXT_PATH,
  GUEST_REVIEW_THREADS_PATH,
  parseBwrapProbeOutput,
  probeBwrapCapabilities,
  PROXY_BRIDGE_PORT,
  ROUND_START_MARKER,
  runBwrapRound,
} from '../verify-pr-bwrap-host.mjs';
import {
  BWRAP_REQUIRED_NAMESPACES,
  checkBoundary,
  checkExecutionRecord,
} from '../verify-pr-check.mjs';
import { isTokenFileRevoked } from '../verify-pr-model-proxy.mjs';
import { inspectPidState } from '../verify-pr-vm-lifecycle.mjs';

const BWRAP_SCRIPT = fileURLToPath(
  new URL('../verify-pr-bwrap-host.mjs', import.meta.url),
);
const EXEC_HELPER_SCRIPT = fileURLToPath(
  new URL('../verify-pr-bwrap-exec.py', import.meta.url),
);
const CHECK_SCRIPT = fileURLToPath(
  new URL('../verify-pr-check.mjs', import.meta.url),
);
const BASE_OID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HEAD_OID = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const cleanups = [];

function makeTempDir(prefix = 'vbw-') {
  const base = existsSync('/tmp') ? '/tmp' : tmpdir();
  const dir = realpathSync(mkdtempSync(join(base, prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function initGitPrClone(dir, message = 'init') {
  mkdirSync(dir, { recursive: true });
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_AUTHOR_DATE: '2026-12-01T00:00:00Z',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_COMMITTER_DATE: '2026-12-01T00:00:00Z',
  };
  const initRes = spawnSync('git', ['init', '-q', dir], {
    encoding: 'utf8',
    env: gitEnv,
  });
  if (initRes.status !== 0) {
    throw new Error(`git init failed: ${initRes.stderr}`);
  }
  spawnSync('git', ['-C', dir, 'config', 'core.hooksPath', '/dev/null'], {
    encoding: 'utf8',
    env: gitEnv,
  });
  spawnSync('git', ['-C', dir, 'config', 'commit.gpgsign', 'false'], {
    encoding: 'utf8',
    env: gitEnv,
  });
  spawnSync('git', ['-C', dir, 'config', 'tag.gpgsign', 'false'], {
    encoding: 'utf8',
    env: gitEnv,
  });
  const commitRes = spawnSync(
    'git',
    [
      '-C',
      dir,
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '--no-verify',
      '-q',
      '-m',
      message,
    ],
    { encoding: 'utf8', env: gitEnv },
  );
  if (commitRes.status !== 0) {
    throw new Error(`git commit failed: ${commitRes.stderr}`);
  }
  const headRes = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
    env: gitEnv,
  });
  if (headRes.status !== 0) {
    throw new Error(`git rev-parse HEAD failed: ${headRes.stderr}`);
  }
  return headRes.stdout.trim();
}

// Commit whatever the fixture just placed in the checkout and return the new
// HEAD, so a round can run on a clean tree that still carries the hostile
// artifact under test.
function commitFixtureTree(dir, message) {
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  spawnSync('git', ['-C', dir, 'add', '-A'], { encoding: 'utf8', env });
  const res = spawnSync(
    'git',
    [
      '-C',
      dir,
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--no-verify',
      '-q',
      '-m',
      message,
    ],
    { encoding: 'utf8', env },
  );
  if (res.status !== 0) {
    throw new Error(`fixture commit failed: ${res.stderr}`);
  }
  return spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
    env,
  }).stdout.trim();
}

// Rewrites the cached stat metadata and trailing SHA-1 of `.git/index` for
// `relName`, then advances the index mtime so `git status` and `git ls-files -v`
// trust the forged entry even after the tracked file's bytes were modified.
function forgeIndexEntryStat(cloneDir, relName) {
  const targetFile = join(cloneDir, relName);
  const st = statSync(targetFile, { bigint: true });
  const indexPath = join(cloneDir, '.git', 'index');
  const idxBuf = Buffer.from(readFileSync(indexPath));
  const version = idxBuf.readUInt32BE(4);
  const entryCount = idxBuf.readUInt32BE(8);
  let off = 12;
  let patched = false;
  for (let i = 0; i < entryCount; i++) {
    const flags = idxBuf.readUInt16BE(off + 60);
    const nameOff =
      version >= 3 && (flags & 0x4000) !== 0 ? off + 64 : off + 62;
    const nul = idxBuf.indexOf(0, nameOff);
    const name = idxBuf.subarray(nameOff, nul).toString('utf8');
    if (name === relName) {
      const ctimeSec = Number(st.ctimeNs / 1_000_000_000n) >>> 0;
      const ctimeNs = Number(st.ctimeNs % 1_000_000_000n) >>> 0;
      const mtimeSec = Number(st.mtimeNs / 1_000_000_000n) >>> 0;
      const mtimeNs = Number(st.mtimeNs % 1_000_000_000n) >>> 0;
      idxBuf.writeUInt32BE(ctimeSec, off + 0);
      idxBuf.writeUInt32BE(ctimeNs, off + 4);
      idxBuf.writeUInt32BE(mtimeSec, off + 8);
      idxBuf.writeUInt32BE(mtimeNs, off + 12);
      idxBuf.writeUInt32BE(Number(st.dev & 0xffffffffn) >>> 0, off + 16);
      idxBuf.writeUInt32BE(Number(st.ino & 0xffffffffn) >>> 0, off + 20);
      idxBuf.writeUInt32BE(Number(st.uid & 0xffffffffn) >>> 0, off + 28);
      idxBuf.writeUInt32BE(Number(st.gid & 0xffffffffn) >>> 0, off + 32);
      idxBuf.writeUInt32BE(Number(st.size & 0xffffffffn) >>> 0, off + 36);
      patched = true;
      break;
    }
    const rawLen = nul - off + 1;
    off += Math.ceil(rawLen / 8) * 8;
  }
  expect(patched).toBe(true);
  const digest = createHash('sha1')
    .update(idxBuf.subarray(0, idxBuf.length - 20))
    .digest();
  digest.copy(idxBuf, idxBuf.length - 20);
  writeFileSync(indexPath, idxBuf);
  const future = new Date(Date.now() + 5000);
  utimesSync(indexPath, future, future);
}

function writeHostContext(dir, overrides = {}) {
  const effectiveHead = overrides.headRefOid ?? HEAD_OID;
  const snapshot = {
    repo: 'QwenLM/qwen-code',
    number: 18900,
    baseRefOid: BASE_OID,
    headRefOid: effectiveHead,
    trustClassification: {
      prTrust: 'collaborator',
      executionClass: 'trusted-shared-kernel',
      escalationReasons: [],
      headRefOid: effectiveHead,
    },
    ...overrides,
  };
  const text = `${JSON.stringify(snapshot, null, 2)}\n`;
  const path = join(dir, 'pr.json');
  writeFileSync(path, text, { mode: 0o600 });
  return { path, sha256: sha256Text(text), snapshot };
}

// A round that publishes merge-ready needs the review binding `prepare
// --execution bwrap` embeds: without it the review-coverage gate refuses the
// verdict. Plan-level tests keep using writeHostContext so the legacy
// companion-resolution paths stay reachable.
const EMPTY_REVIEW_STATE = {
  threads: [],
  changeRequests: [],
  reviewCount: 0,
  reviewBodies: [],
  issueCommentCount: 0,
  issueComments: [],
};

function writePublishableHostContext(dir, overrides = {}) {
  return writeHostContext(dir, {
    reviewState: EMPTY_REVIEW_STATE,
    reviewSha256: sha256Text(
      `${JSON.stringify(EMPTY_REVIEW_STATE, null, 2)}\n`,
    ),
    fidelityTriggerPaths: [],
    ...overrides,
  });
}

function nodeToolchainForHost() {
  const binDir = dirname(realpathSync(process.execPath));
  // Guest PATH only includes /usr/bin and /bin, not /usr/local/bin.
  if (binDir === '/usr/bin') {
    return { toolchainBinds: [], nodeCmd: process.execPath };
  }
  const prefix = dirname(binDir);
  return {
    toolchainBinds: [{ hostPath: prefix, name: 'node' }],
    nodeCmd: '/opt/node/bin/node',
  };
}

function seedPassingArtifacts(artifactDir, headOid = HEAD_OID) {
  mkdirSync(join(artifactDir, 'evidence'), { recursive: true });
  writeFileSync(
    join(artifactDir, 'context.json'),
    `${JSON.stringify({
      repo: 'QwenLM/qwen-code',
      pr: 18900,
      baseRefOid: BASE_OID,
      headRefOid: headOid,
    })}\n`,
  );
  writeFileSync(join(artifactDir, 'verdict.txt'), 'merge-ready\n');
  writeFileSync(
    join(artifactDir, 'assertions.json'),
    `${JSON.stringify(
      {
        pass: 1,
        fail: 0,
        total: 1,
        transform: 'none',
        assertions: [
          {
            id: 'A1',
            claim: 'trusted-shared-kernel bwrap check passed',
            status: 'pass',
            attribution: 'pr',
            evidence: 'evidence/check-ok.png',
          },
        ],
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(artifactDir, 'report.md'),
    [
      `PR #18900 at ${headOid} — **Verdict: merge-ready** — verified inside bwrap sandbox.`,
      '',
      '## Assertions',
      '',
      '1 passed · 0 failed · 1 total.',
      '',
      '## Methodology',
      '',
      '**Boundary.** Executed inside a host-orchestrated Bubblewrap (`bwrap`) `trusted-shared-kernel` sandbox with minimal tmpfs root and `--unshare-all`.',
      '**Transform.** none.',
      '',
    ].join('\n'),
  );
  // Minimal 1x1 PNG bytes for evidence presence check.
  writeFileSync(
    join(artifactDir, 'evidence', 'check-ok.png'),
    Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    ),
  );
}

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()();
    } catch {
      // Ignore cleanup errors.
    }
  }
});

function evalClassicBpf(prog, { nr, arch, arg0 = 0 }) {
  const data = Buffer.alloc(64);
  data.writeUInt32LE(nr >>> 0, 0);
  data.writeUInt32LE(arch >>> 0, 4);
  data.writeUInt32LE(arg0 >>> 0, 16);
  let a = 0;
  let pc = 0;
  const count = prog.length / 8;
  while (pc < count) {
    const off = pc * 8;
    const code = prog.readUInt16LE(off);
    const jt = prog.readUInt8(off + 2);
    const jf = prog.readUInt8(off + 3);
    const k = prog.readUInt32LE(off + 4);
    pc += 1;
    if (code === 0x20) {
      a = data.readUInt32LE(k);
    } else if (code === 0x15) {
      pc += a === k ? jt : jf;
    } else if (code === 0x45) {
      pc += (a & k) !== 0 ? jt : jf;
    } else if (code === 0x06) {
      return k;
    } else {
      throw new Error(`unsupported opcode 0x${code.toString(16)}`);
    }
  }
  throw new Error('BPF program fell off end');
}

describe('verify-pr-bwrap-host unit tests', () => {
  it('evaluates x64 (including x32 ABI rejection) and arm64 classic BPF seccomp filters across full syscall matrix', () => {
    const ALLOW = 0x7fff0000;
    const EPERM = 0x00050001;
    const ENOSYS = 0x00050026;
    const CLONE_NEWUSER = 0x10000000;
    const X32_BIT = 0x40000000;
    const ARCH_X64 = 0xc000003e;
    const ARCH_ARM64 = 0xc00000b7;

    const x64 = buildNestedUsernsSeccompBpf('x64');
    const arm64 = buildNestedUsernsSeccompBpf('arm64');
    expect(Buffer.isBuffer(x64)).toBe(true);
    expect(Buffer.isBuffer(arm64)).toBe(true);
    expect(x64.length).toBe(13 * 8);
    expect(arm64.length).toBe(12 * 8);
    expect(buildNestedUsernsSeccompBpf('riscv64')).toBeNull();

    // x64 matrix: normal syscalls, clone/unshare with & without CLONE_NEWUSER,
    // clone3 -> ENOSYS, x32 ABI bit -> EPERM, wrong arch -> EPERM.
    expect(evalClassicBpf(x64, { arch: ARCH_X64, nr: 0 })).toBe(ALLOW);
    expect(
      evalClassicBpf(x64, { arch: ARCH_X64, nr: 56, arg0: CLONE_NEWUSER }),
    ).toBe(EPERM);
    expect(evalClassicBpf(x64, { arch: ARCH_X64, nr: 56, arg0: 0x11 })).toBe(
      ALLOW,
    );
    expect(
      evalClassicBpf(x64, { arch: ARCH_X64, nr: 272, arg0: CLONE_NEWUSER }),
    ).toBe(EPERM);
    expect(evalClassicBpf(x64, { arch: ARCH_X64, nr: 272, arg0: 0 })).toBe(
      ALLOW,
    );
    expect(evalClassicBpf(x64, { arch: ARCH_X64, nr: 435 })).toBe(ENOSYS);
    expect(
      evalClassicBpf(x64, {
        arch: ARCH_X64,
        nr: 56 | X32_BIT,
        arg0: CLONE_NEWUSER,
      }),
    ).toBe(EPERM);
    expect(
      evalClassicBpf(x64, {
        arch: ARCH_X64,
        nr: 272 | X32_BIT,
        arg0: CLONE_NEWUSER,
      }),
    ).toBe(EPERM);
    expect(evalClassicBpf(x64, { arch: ARCH_X64, nr: 0 | X32_BIT })).toBe(
      EPERM,
    );
    expect(evalClassicBpf(x64, { arch: ARCH_ARM64, nr: 0 })).toBe(EPERM);

    // arm64 matrix
    expect(evalClassicBpf(arm64, { arch: ARCH_ARM64, nr: 63 })).toBe(ALLOW);
    expect(
      evalClassicBpf(arm64, {
        arch: ARCH_ARM64,
        nr: 220,
        arg0: CLONE_NEWUSER,
      }),
    ).toBe(EPERM);
    expect(
      evalClassicBpf(arm64, { arch: ARCH_ARM64, nr: 220, arg0: 0x11 }),
    ).toBe(ALLOW);
    expect(
      evalClassicBpf(arm64, {
        arch: ARCH_ARM64,
        nr: 97,
        arg0: CLONE_NEWUSER,
      }),
    ).toBe(EPERM);
    expect(evalClassicBpf(arm64, { arch: ARCH_ARM64, nr: 435 })).toBe(ENOSYS);
    expect(evalClassicBpf(arm64, { arch: ARCH_X64, nr: 63 })).toBe(EPERM);
  });

  it('builds a deterministic minimal-tmpfs launch plan and refuses sensitive host paths and credential env vars', () => {
    const root = makeTempDir('vbw-plan-');
    const prClone = join(root, 'clone');
    const artifact = join(prClone, 'tmp', 'pr18900-verify-20261201-120000');
    const homesRoot = join(root, 'homes');
    const fakeHome = join(homesRoot, 'user-a');
    const siblingHome = join(homesRoot, 'user-b');
    const fakeTool = join(fakeHome, 'opt', 'node22');
    const fakeSsh = join(fakeHome, '.ssh');
    const fakeConfig = join(fakeHome, '.config');
    const fakeGh = join(fakeConfig, 'gh');
    const fakeQwen = join(fakeHome, '.qwen');
    mkdirSync(join(fakeTool, 'bin'), { recursive: true });
    mkdirSync(siblingHome, { recursive: true });
    mkdirSync(fakeSsh, { recursive: true });
    mkdirSync(fakeGh, { recursive: true });
    mkdirSync(fakeQwen, { recursive: true });
    mkdirSync(artifact, { recursive: true });

    const bpf = buildNestedUsernsSeccompBpf('x64');
    const plan = buildBwrapLaunchPlan({
      runId: 'bw-unit-01',
      prCloneDir: prClone,
      artifactDir: artifact,
      toolchainBinds: [{ hostPath: fakeTool, name: 'node' }],
      envVars: { CUSTOM_FLAG: '1' },
      command: ['/opt/node/bin/node', '-v'],
      seccompBpf: bpf,
      prlimitPath: '/usr/bin/prlimit',
      maxFsizeBytes: 1024 * 1024,
      maxNproc: 256,
      hostHome: fakeHome,
    });

    // R1-9: assert security properties (contiguous pairs, values, fd numbers) rather than shapes.
    expect(plan.argv).toContain('--unshare-all');
    const hostnameIdx = plan.argv.indexOf('--hostname');
    expect(hostnameIdx).toBeGreaterThan(-1);
    expect(plan.argv[hostnameIdx + 1]).toBe('verify-bwrap');
    expect(plan.argv).toContain('--die-with-parent');
    expect(plan.argv).toContain('--new-session');
    const hasPair = (arr, a, b) =>
      arr.some((v, idx) => v === a && arr[idx + 1] === b);
    const hasTriple = (arr, a, b, c) =>
      arr.some((v, idx) => v === a && arr[idx + 1] === b && arr[idx + 2] === c);
    expect(hasPair(plan.argv, '--tmpfs', '/')).toBe(true);
    expect(hasPair(plan.argv, '--ro-bind', '/')).toBe(false);
    expect(hasPair(plan.argv, '--bind', '/')).toBe(false);
    // R2-7 & R3-4: bind only individual public CA bundle/config files, never /etc/ssl, /etc/pki,
    // /etc/ssl/certs, or /etc/pki/tls/certs directories (macOS-safe: checks only /etc/... mount args,
    // not macOS /private/tmp clone paths).
    const allowedEtcBinds = new Set([
      '/etc/ld.so.cache',
      '/etc/alternatives',
      '/etc/ssl/certs/ca-certificates.crt',
      '/etc/ssl/certs/ca-bundle.crt',
      '/etc/ssl/cert.pem',
      '/etc/ssl/openssl.cnf',
      '/etc/pki/tls/certs/ca-bundle.crt',
      '/etc/pki/tls/certs/ca-bundle.trust.crt',
      '/etc/pki/tls/cert.pem',
      '/etc/pki/tls/openssl.cnf',
      '/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem',
      '/etc/pki/ca-trust/extracted/openssl/ca-bundle.trust.crt',
    ]);
    expect(
      hasTriple(
        plan.argv,
        '--ro-bind-try',
        '/etc/ssl/certs/ca-certificates.crt',
        '/etc/ssl/certs/ca-certificates.crt',
      ),
    ).toBe(true);
    expect(
      hasTriple(
        plan.argv,
        '--ro-bind-try',
        '/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem',
        '/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem',
      ),
    ).toBe(true);
    for (const forbiddenDir of [
      '/etc/ssl',
      '/etc/pki',
      '/etc/ssl/certs',
      '/etc/ssl/private',
      '/etc/ca-certificates',
      '/etc/pki/tls/certs',
      '/etc/pki/tls/private',
      '/etc/pki/ca-trust/extracted',
    ]) {
      expect(hasPair(plan.argv, '--ro-bind-try', forbiddenDir)).toBe(false);
      expect(hasPair(plan.argv, '--ro-bind', forbiddenDir)).toBe(false);
    }
    for (let i = 0; i < plan.argv.length - 2; i += 1) {
      if (
        (plan.argv[i] === '--ro-bind' || plan.argv[i] === '--ro-bind-try') &&
        plan.argv[i + 1].startsWith('/etc/')
      ) {
        expect(allowedEtcBinds.has(plan.argv[i + 1]), plan.argv[i + 1]).toBe(
          true,
        );
      }
    }
    expect(hasTriple(plan.argv, '--ro-bind-data', '3', '/etc/passwd')).toBe(
      true,
    );
    expect(hasTriple(plan.argv, '--ro-bind-data', '4', '/etc/group')).toBe(
      true,
    );
    expect(hasTriple(plan.argv, '--ro-bind-data', '5', '/etc/hosts')).toBe(
      true,
    );
    expect(
      hasTriple(plan.argv, '--ro-bind-data', '6', '/etc/nsswitch.conf'),
    ).toBe(true);
    expect(
      hasTriple(plan.argv, '--ro-bind-data', '7', EXEC_HELPER_GUEST_PATH),
    ).toBe(true);
    expect(hasPair(plan.argv, '--seccomp', '8')).toBe(true);
    const prlimitIdx = plan.argv.indexOf('/usr/bin/prlimit');
    expect(prlimitIdx).toBeGreaterThan(-1);
    expect(plan.argv[prlimitIdx + 1]).toBe(`--fsize=${1024 * 1024}`);
    expect(plan.argv[prlimitIdx + 2]).toBe('--nproc=256');
    expect(plan.argv[prlimitIdx + 3]).toBe('--');
    expect(plan.env.HOME).toBe('/home/verify');
    expect(plan.env.PATH).toContain('/opt/node/bin');
    expect(plan.env.CUSTOM_FLAG).toBe('1');
    expect(plan.artifactGuestPath).toBe(
      '/work/tmp/pr18900-verify-20261201-120000',
    );
    expect(plan.launchPolicyDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(plan.seccompApplied).toBe(true);

    // R3-5: artifactDir equal to or containing prCloneDir must be refused.
    const workParent = join(root, 'work-parent');
    const nestedClone = join(workParent, 'nested-clone');
    mkdirSync(nestedClone, { recursive: true });
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-art-eq-clone',
        prCloneDir: nestedClone,
        artifactDir: nestedClone,
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/artifactDir must not equal or contain prCloneDir/);
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-art-contains-clone',
        prCloneDir: nestedClone,
        artifactDir: workParent,
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/artifactDir must not equal or contain prCloneDir/);

    // Caller-supplied unreadable hostHome fails closed, and proxySocketDir overlap/sensitive path is refused.
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-bad-explicit-home',
        prCloneDir: prClone,
        artifactDir: artifact,
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: join(root, 'missing-explicit-home'),
      }),
    ).toThrow(/sensitive host path/);
    // R8-1: a home of '/' would make every absolute path "inside a protected
    // home", silently disabling the sibling-home refusal, so it fails closed.
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-root-home',
        prCloneDir: prClone,
        artifactDir: artifact,
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: '/',
      }),
    ).toThrow(/host home directory resolves to the filesystem root/);
    // G6 (round-18): the non-absolute refusal had no fixture, so disabling it
    // survived the whole suite.
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-relative-home',
        prCloneDir: prClone,
        artifactDir: artifact,
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: 'relative-home',
      }),
    ).toThrow(/hostHome must be an absolute path/);
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-bad-proxy-overlap',
        prCloneDir: prClone,
        artifactDir: artifact,
        proxySocketDir: prClone,
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/proxySocketDir overlapping/);
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-bad-auth-env',
        prCloneDir: prClone,
        artifactDir: artifact,
        envVars: { SERVICE_AUTH: 'secret' },
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/credential environment variable/);
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-bad-key-env',
        prCloneDir: prClone,
        artifactDir: artifact,
        envVars: { SIGNING_KEY: 'secret' },
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/credential environment variable/);

    // R5-5 & deferred credential dirs: exact temp roots and whole .docker/.kube trees refused.
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-temp-root-art',
        prCloneDir: prClone,
        artifactDir: '/tmp',
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/sensitive host path.*temp-root-directory/);
    const fakeDockerContexts = join(fakeHome, '.docker', 'contexts');
    const fakeKubeCache = join(fakeHome, '.kube', 'cache');
    mkdirSync(fakeDockerContexts, { recursive: true });
    mkdirSync(fakeKubeCache, { recursive: true });
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-docker-contexts',
        prCloneDir: prClone,
        artifactDir: fakeDockerContexts,
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/sensitive host path.*credential-path/);
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-kube-cache',
        prCloneDir: prClone,
        artifactDir: fakeKubeCache,
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/sensitive host path.*credential-path/);

    // R4-2 & R5-2: a real home-parent directory is always refused. The guard
    // rejects /home, /Users and /root, but each platform can only express the
    // spelling whose realpath is itself: macOS resolves /home through
    // auto_home to /System/Volumes/Data/home (so only /Users fires there),
    // while Linux fires on /home and /root. Temp-rooted mkdtemp parents
    // (e.g. /tmp/vbw-plan-xxx) do not false-positive regular clones.
    for (const homeParent of process.platform === 'darwin'
      ? ['/Users']
      : ['/home', '/root']) {
      if (!existsSync(homeParent) || realpathSync(homeParent) !== homeParent) {
        continue;
      }
      expect(() =>
        buildBwrapLaunchPlan({
          runId: `bw-home-parent-${homeParent.slice(1)}`,
          prCloneDir: prClone,
          artifactDir: homeParent,
          command: ['/usr/bin/true'],
          prlimitPath: '/usr/bin/prlimit',
          hostHome: fakeHome,
        }),
      ).toThrow(/sensitive host path.*home-parent-directory/);
    }

    let realPasswdHome = null;
    try {
      const candidate = userInfo().homedir;
      if (candidate && existsSync(candidate)) {
        realPasswdHome = realpathSync(candidate);
      }
    } catch {
      realPasswdHome = null;
    }
    if (realPasswdHome) {
      const decoyHome = join(root, 'decoy-home');
      mkdirSync(decoyHome, { recursive: true });
      const prevHome = process.env.HOME;
      process.env.HOME = decoyHome;
      try {
        expect(
          () =>
            buildBwrapLaunchPlan({
              runId: 'bw-decoy-home-passwd-escape',
              prCloneDir: prClone,
              artifactDir: realPasswdHome,
              command: ['/usr/bin/true'],
              prlimitPath: '/usr/bin/prlimit',
            }),
          // A passwd home that is itself a home parent (/root in a root-run
          // container) is refused by that earlier gate instead. Either reason
          // proves the decoy HOME did not let the real home escape.
        ).toThrow(
          /sensitive host path.*(host-home-directory|home-parent-directory)/,
        );
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
      }
    }

    // Deferred :954 & :1085: PATH override in envVars and malformed seccompBpf fail closed.
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-path-override',
        prCloneDir: prClone,
        artifactDir: artifact,
        envVars: { PATH: '/tmp/evil' },
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/refusing PATH override/);
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-bad-seccomp-bpf',
        prCloneDir: prClone,
        artifactDir: artifact,
        seccompBpf: 'not-a-buffer',
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/seccompBpf must be null or a non-empty 8-byte-aligned/);

    // Audit sweep S1/S2/S6/S7: pin the remaining input-shape guards so each
    // is independently load-bearing (NUL workCwd, empty command part,
    // non-string env value, unaligned BPF length).
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-nul-workcwd',
        prCloneDir: prClone,
        artifactDir: artifact,
        workCwd: '/work\0evil',
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/workCwd must be a POSIX absolute path/);
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-empty-command-part',
        prCloneDir: prClone,
        artifactDir: artifact,
        command: ['/usr/bin/true', ''],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/command must be a non-empty array of non-empty strings/);
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-nonstring-env-value',
        prCloneDir: prClone,
        artifactDir: artifact,
        envVars: { MY_FLAG: 42 },
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/envVars\.MY_FLAG must be a string/);
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-unaligned-bpf',
        prCloneDir: prClone,
        artifactDir: artifact,
        seccompBpf: Buffer.alloc(9),
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/seccompBpf must be null or a non-empty 8-byte-aligned/);

    // R1-3: positive resource caps without an absolute prlimitPath must throw.
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-unit-noprlimit',
        prCloneDir: prClone,
        artifactDir: artifact,
        command: ['/usr/bin/true'],
        maxFsizeBytes: 1024,
        prlimitPath: null,
        hostHome: fakeHome,
      }),
    ).toThrow(/prlimitPath must be an absolute path/);

    // Refuses mounting /, host $HOME, .ssh, .config, .config/gh, .qwen, and sensitive prCloneDir/artifactDir/trustedScriptsDir.
    for (const badPath of [
      '/',
      fakeHome,
      fakeSsh,
      fakeConfig,
      fakeGh,
      fakeQwen,
    ]) {
      expect(() =>
        buildBwrapLaunchPlan({
          runId: 'bw-unit-bad',
          prCloneDir: prClone,
          artifactDir: artifact,
          toolchainBinds: [{ hostPath: badPath, name: 'bad' }],
          command: ['/usr/bin/true'],
          prlimitPath: '/usr/bin/prlimit',
          hostHome: fakeHome,
        }),
      ).toThrow(/sensitive host path/);
    }
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-unit-sens-clone',
        prCloneDir: fakeHome,
        artifactDir: artifact,
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/prCloneDir points to sensitive host path/);
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-unit-sens-art',
        prCloneDir: prClone,
        artifactDir: fakeSsh,
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/artifactDir points to sensitive host path/);
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-unit-sens-trusted',
        prCloneDir: prClone,
        artifactDir: artifact,
        trustedScriptsDir: fakeSsh,
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/trustedScriptsDir points to sensitive host path/);

    // R12-1: structural refusal for unlisted dot-directories under $HOME
    // (~/.gnupg, ~/.cargo, ~/.password-store, ~/.m2, ~/.terraform.d) and for
    // credential/dot directories symlinked outside $HOME.
    for (const rel of [
      '.gnupg',
      join('.gnupg', 'private-keys-v1.d'),
      '.cargo',
      '.password-store',
      '.m2',
      '.terraform.d',
    ]) {
      const dotDir = join(fakeHome, rel);
      mkdirSync(dotDir, { recursive: true });
      expect(
        () =>
          buildBwrapLaunchPlan({
            runId: 'bw-r12-1-art',
            prCloneDir: prClone,
            artifactDir: dotDir,
            command: ['/usr/bin/true'],
            prlimitPath: '/usr/bin/prlimit',
            hostHome: fakeHome,
          }),
        `artifactDir ${rel}`,
      ).toThrow(/sensitive host path/);
      expect(
        () =>
          buildBwrapLaunchPlan({
            runId: 'bw-r12-1-trusted',
            prCloneDir: prClone,
            artifactDir: artifact,
            trustedScriptsDir: dotDir,
            command: ['/usr/bin/true'],
            prlimitPath: '/usr/bin/prlimit',
            hostHome: fakeHome,
          }),
        `trustedScriptsDir ${rel}`,
      ).toThrow(/sensitive host path/);
      expect(
        () =>
          buildBwrapLaunchPlan({
            runId: 'bw-r12-1-tool',
            prCloneDir: prClone,
            artifactDir: artifact,
            toolchainBinds: [{ hostPath: dotDir, name: 'tools' }],
            command: ['/usr/bin/true'],
            prlimitPath: '/usr/bin/prlimit',
            hostHome: fakeHome,
          }),
        `toolchain ${rel}`,
      ).toThrow(/sensitive host path/);
    }
    const symHome = join(root, 'sym-cred-home');
    const symHomeAlias = join(root, 'sym-cred-home-alias');
    const outsideSsh = join(root, 'outside-ssh-keys');
    const outsideGpg = join(root, 'outside-gpg-keys');
    const outsideGh = join(root, 'outside-gh-creds');
    const outsideKeyrings = join(root, 'outside-local-keyrings');
    mkdirSync(join(symHome, '.config'), { recursive: true });
    mkdirSync(join(symHome, '.local', 'share'), { recursive: true });
    mkdirSync(outsideSsh, { recursive: true });
    mkdirSync(outsideGpg, { recursive: true });
    mkdirSync(outsideGh, { recursive: true });
    mkdirSync(outsideKeyrings, { recursive: true });
    symlinkSync(symHome, symHomeAlias);
    symlinkSync(outsideSsh, join(symHome, '.ssh'));
    symlinkSync(outsideGpg, join(symHome, '.gnupg'));
    symlinkSync(outsideGh, join(symHome, '.config', 'gh'));
    symlinkSync(outsideKeyrings, join(symHome, '.local', 'share', 'keyrings'));
    for (const [target, homeArg] of [
      [join(symHome, '.ssh'), symHome],
      [outsideSsh, symHome],
      [join(symHome, '.gnupg'), symHome],
      [outsideGpg, symHome],
      [join(symHome, '.config', 'gh'), symHome],
      [outsideGh, symHome],
      [join(symHome, '.local', 'share', 'keyrings'), symHome],
      [join(symHomeAlias, '.local', 'share', 'keyrings'), symHomeAlias],
    ]) {
      expect(
        () =>
          buildBwrapLaunchPlan({
            runId: 'bw-r12-1-sym',
            prCloneDir: prClone,
            artifactDir: artifact,
            toolchainBinds: [{ hostPath: target, name: 'tools' }],
            command: ['/usr/bin/true'],
            prlimitPath: '/usr/bin/prlimit',
            hostHome: homeArg,
          }),
        `symlinked credential ${target}`,
      ).toThrow(/sensitive host path/);
    }

    // bindSourceRoots must stop at `--` so workload args shaped like mount
    // flags are not mistaken for host mount sources.
    const argPlan = buildBwrapLaunchPlan({
      runId: 'bw-bind-stop',
      prCloneDir: prClone,
      artifactDir: artifact,
      command: ['/usr/bin/true', '--ro-bind', root, '/ignored'],
      prlimitPath: '/usr/bin/prlimit',
      hostHome: fakeHome,
    });
    expect(bindSourceRoots(argPlan.argv)).not.toContain(realpathSync(root));

    // R1-13: refuse trustedScriptsDir or toolchainBinds overlapping writable prCloneDir/artifactDir.
    const cloneScripts = join(prClone, 'scripts');
    mkdirSync(cloneScripts, { recursive: true });
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-unit-overlap-trusted',
        prCloneDir: prClone,
        artifactDir: artifact,
        trustedScriptsDir: cloneScripts,
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/trustedScriptsDir must not overlap/);
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-unit-overlap-tool',
        prCloneDir: prClone,
        artifactDir: artifact,
        toolchainBinds: [{ hostPath: cloneScripts, name: 'tools' }],
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/refusing toolchain bind overlapping/);

    // R1-1: gate Linux-specific /etc, /var, /home, /run assertions on Linux (macOS symlinks /etc and /var to /private).
    if (process.platform === 'linux') {
      for (const [sysPath, errPattern] of [
        ['/etc', /sensitive-system-path:\/etc/],
        ['/var', /sensitive-system-path:\/var\/run/],
        ['/home', /home-parent-directory/],
        ['/run', /sensitive-system-path:\/run/],
      ]) {
        if (existsSync(sysPath)) {
          expect(() =>
            buildBwrapLaunchPlan({
              runId: 'bw-unit-sys',
              prCloneDir: prClone,
              artifactDir: artifact,
              toolchainBinds: [{ hostPath: sysPath, name: 'sys' }],
              command: ['/usr/bin/true'],
              prlimitPath: '/usr/bin/prlimit',
              hostHome: fakeHome,
            }),
          ).toThrow(errPattern);
        }
      }
    }
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-unit-cwd',
        prCloneDir: prClone,
        artifactDir: artifact,
        workCwd: 'relative/path',
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/workCwd must be a POSIX absolute path/);
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-unit-envkey',
        prCloneDir: prClone,
        artifactDir: artifact,
        envVars: { 'BAD=KEY': '1' },
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/invalid environment variable name/);

    // Refuses credential env vars (including R1-11 datastore URIs & R1-17 bwrap-only names), prefix/suffix/infix secret names, and HOME/QWEN_HOME overrides.
    for (const badEnv of [
      { OPENAI_API_KEY: 'sk-secret' },
      { GH_TOKEN: 'ghp_secret' },
      { CI_BOT_PAT: 'pat-secret' },
      { ACTIONS_RUNTIME_TOKEN: 'rt-secret' },
      { NODE_AUTH_TOKEN: 'npm-secret' },
      { CUSTOM_SECRET: 'custom-secret' },
      { TOKEN_PREFIX: 'prefix-secret' },
      { SECRET_VALUE: 'prefix-secret-2' },
      { API_KEY_PRIMARY: 'infix-secret' },
      { GITHUB_APP_PRIVATE_KEY: 'pem-secret' },
      { CI_JOB_JWT: 'jwt-secret' },
      { DATABASE_URL: 'postgres://u:p@h/db' },
      { MONGODB_URI: 'mongodb+srv://u:p@c/db' },
      { MONGO_URI: 'mongodb://u:p@h/db' },
      { PGPASSWORD: 'pg-secret' },
      { MYSQL_PWD: 'mysql-secret' },
      { DOCKER_AUTH_CONFIG: '{"auths":{}}' },
      { SANDBOX_MOUNTS: '/:/host' },
      { HOME: '/root' },
      { QWEN_HOME: '/tmp/qwen' },
    ]) {
      expect(() =>
        buildBwrapLaunchPlan({
          runId: 'bw-unit-env',
          prCloneDir: prClone,
          artifactDir: artifact,
          envVars: badEnv,
          command: ['/usr/bin/true'],
          prlimitPath: '/usr/bin/prlimit',
          hostHome: fakeHome,
        }),
      ).toThrow(/refusing/);
    }

    // Refuses path-traversal and duplicate toolchain names.
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-unit-name',
        prCloneDir: prClone,
        artifactDir: artifact,
        toolchainBinds: [{ hostPath: fakeTool, name: '../etc' }],
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/invalid toolchain name/);
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-unit-dup',
        prCloneDir: prClone,
        artifactDir: artifact,
        toolchainBinds: [
          { hostPath: fakeTool, name: 'node' },
          { hostPath: fakeTool, name: 'node' },
        ],
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        hostHome: fakeHome,
      }),
    ).toThrow(/duplicate toolchain/);
  });

  it('refuses non-linux platforms, missing/symlinked/group-writable bwrap binaries, missing prlimit, and probe setup failures in probeBwrapCapabilities', () => {
    const mac = probeBwrapCapabilities({ platform: 'darwin', arch: 'arm64' });
    expect(mac.ok).toBe(false);
    expect(mac.bwrapAvailable).toBe(false);
    expect(mac.reasons).toContain('unsupported-platform:darwin');

    const root = makeTempDir('vbw-bin-');
    const missing = probeBwrapCapabilities({
      platform: 'linux',
      bwrapBin: join(root, 'missing-bwrap'),
    });
    expect(missing.ok).toBe(false);
    expect(missing.reasons[0]).toMatch(/^bwrap-missing/);

    const target = join(root, 'real-file');
    writeFileSync(target, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const link = join(root, 'sym-bwrap');
    symlinkSync(target, link);
    const sym = probeBwrapCapabilities({ platform: 'linux', bwrapBin: link });
    expect(sym.ok).toBe(false);
    expect(sym.reasons).toContain('bwrap-symlink-refused');

    // R1-12: group-writable (0o775) binary must be refused.
    if (process.platform === 'linux') {
      const grpBin = join(root, 'group-writable-bwrap');
      writeFileSync(grpBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      chmodSync(grpBin, 0o775);
      const grpRes = probeBwrapCapabilities({
        platform: 'linux',
        bwrapBin: grpBin,
      });
      expect(grpRes.ok).toBe(false);
      expect(grpRes.reasons).toContain('bwrap-group-writable');

      // R1-3: missing prlimit must fail closed in probeBwrapCapabilities on
      // every Linux host, not only hosts where /usr/bin/bwrap is installed.
      const verBin = join(root, 'ver-bwrap');
      writeFileSync(verBin, '#!/bin/sh\necho "bubblewrap 0.9.0"\n', {
        mode: 0o755,
      });
      chmodSync(verBin, 0o755);
      const noPrlimit = probeBwrapCapabilities({
        platform: 'linux',
        bwrapBin: verBin,
        prlimitBin: join(root, 'missing-prlimit'),
      });
      expect(noPrlimit.ok).toBe(false);
      expect(noPrlimit.reasons.some((r) => /^prlimit-missing/.test(r))).toBe(
        true,
      );
    }

    // CLI refuses --no-seccomp on `run`, unpaired --model-upstream, and Windows-style paths in --toolchain.
    const noSeccompCli = spawnSync(
      process.execPath,
      [BWRAP_SCRIPT, 'run', '--no-seccomp', '--', '/usr/bin/true'],
      { encoding: 'utf8' },
    );
    expect(noSeccompCli.status).toBe(2);
    expect(noSeccompCli.stderr).toMatch(/unknown option --no-seccomp/);

    const unpairedModelCli = spawnSync(
      process.execPath,
      [
        BWRAP_SCRIPT,
        'run',
        '--context',
        join(root, 'c'),
        '--context-sha256',
        '0'.repeat(64),
        '--launcher-dir',
        join(root, 'l'),
        '--artifact-dir',
        join(root, 'a'),
        '--pr-clone',
        root,
        '--model-upstream',
        'http://127.0.0.1:8080/v1',
        '--',
        '/usr/bin/true',
      ],
      { encoding: 'utf8' },
    );
    expect(unpairedModelCli.status).toBe(2);
    expect(unpairedModelCli.stderr).toMatch(
      /--model-upstream and --model-key-file must be supplied together/,
    );

    const winToolchainCli = spawnSync(
      process.execPath,
      [
        BWRAP_SCRIPT,
        'run',
        '--toolchain',
        'C:\\opt\\node:node',
        '--',
        '/usr/bin/true',
      ],
      { encoding: 'utf8' },
    );
    expect(winToolchainCli.status).toBe(2);
    expect(winToolchainCli.stderr).toMatch(/POSIX absolute path/);
  });

  it('pins parseBwrapProbeOutput for bwrap 0.4 & 0.11 wordings, 126/127 exclusion, unrelated errors, and status flags (R1-2, R1-9, M4/M5)', () => {
    const hostNs = {
      user: 'user:[1]',
      mnt: 'mnt:[2]',
      pid: 'pid:[3]',
      net: 'net:[4]',
      ipc: 'ipc:[5]',
      uts: 'uts:[6]',
    };
    const makeOut = (
      nestedBlock,
      {
        capEff = '0000000000000000',
        noNewPrivs = '1',
        seccomp = '2',
        rootFs = 'tmpfs',
      } = {},
    ) =>
      [
        'NS:user=user:[11]',
        'NS:mnt=mnt:[12]',
        'NS:pid=pid:[13]',
        'NS:net=net:[14]',
        'NS:ipc=ipc:[15]',
        'NS:uts=uts:[16]',
        '---MOUNTINFO---',
        `42 1 0:30 / / rw - ${rootFs} ${rootFs} rw`,
        '---STATUS---',
        `CapEff:\t${capEff}`,
        `NoNewPrivs:\t${noNewPrivs}`,
        `Seccomp:\t${seccomp}`,
        '---NESTED---',
        nestedBlock,
      ].join('\n');

    // Genuine denial shapes pass: both bwrap 0.4 ("creating new namespace") and 0.11 ("create a new namespace") (R1-2).
    const okParsed = parseBwrapProbeOutput(
      makeOut(
        'RC=1\nbwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces.',
      ),
      hostNs,
    );
    expect(okParsed.nestedUsernsBlocked).toBe(true);
    expect(okParsed.minimalRootObserved).toBe(true);
    expect(okParsed.capEffZero).toBe(true);
    expect(okParsed.noNewPrivs).toBe(true);
    expect(okParsed.seccompMode).toBe('2');

    expect(
      parseBwrapProbeOutput(
        makeOut('RC=1\nbwrap: No permissions to creating new namespace'),
        hostNs,
      ).nestedUsernsBlocked,
    ).toBe(true);
    expect(
      parseBwrapProbeOutput(makeOut('RC=1\nOperation not permitted'), hostNs)
        .nestedUsernsBlocked,
    ).toBe(true);

    // R1-9: negative fixtures for capEffZero, noNewPrivs, seccompMode, minimalRootObserved.
    const badStatus = parseBwrapProbeOutput(
      makeOut('RC=1\nOperation not permitted', {
        capEff: '0000000000000001',
        noNewPrivs: '0',
        seccomp: '0',
        rootFs: 'ext4',
      }),
      hostNs,
    );
    expect(badStatus.capEffZero).toBe(false);
    expect(badStatus.noNewPrivs).toBe(false);
    expect(badStatus.seccompMode).toBe('0');
    expect(badStatus.minimalRootObserved).toBe(false);

    // 127 and 126 must NEVER be counted as blocked — even if stderr contains a denial phrase (kills M4 independently).
    expect(
      parseBwrapProbeOutput(makeOut('RC=127\nOperation not permitted'), hostNs)
        .nestedUsernsBlocked,
    ).toBe(false);
    expect(
      parseBwrapProbeOutput(makeOut('RC=126\nOperation not permitted'), hostNs)
        .nestedUsernsBlocked,
    ).toBe(false);

    // Non-zero exit without a real namespace/EPERM refusal must fail closed (kills M5 independently).
    expect(
      parseBwrapProbeOutput(
        makeOut('RC=1\nexecvp: unrelated dynamic linker failure'),
        hostNs,
      ).nestedUsernsBlocked,
    ).toBe(false);
    expect(
      parseBwrapProbeOutput(makeOut('RC=0\n'), hostNs).nestedUsernsBlocked,
    ).toBe(false);
    // Deferred :389: environmental EPERM without Seccomp: 2 must not certify seccomp enforcement.
    expect(
      parseBwrapProbeOutput(
        makeOut(
          'RC=1\nbwrap: Creating new namespace failed: Operation not permitted',
          { seccomp: '0' },
        ),
        hostNs,
      ).nestedUsernsBlocked,
    ).toBe(false);
    // Deferred :362: ERR and host-identical namespace ids are excluded from namespacesUnshared.
    const partialNsOut = [
      'NS:user=user:[11]',
      'NS:mnt=mnt:[12]',
      'NS:pid=ERR',
      'NS:net=net:[4]',
      'NS:ipc=ipc:[15]',
      'NS:uts=uts:[16]',
      '---MOUNTINFO---',
      '42 1 0:30 / / rw - tmpfs tmpfs rw',
      '---STATUS---',
      'CapEff:\t0000000000000000',
      'NoNewPrivs:\t1',
      'Seccomp:\t2',
      '---NESTED---',
      'RC=1',
      'bwrap: Creating new namespace failed: Operation not permitted',
    ].join('\n');
    const partialParsed = parseBwrapProbeOutput(partialNsOut, hostNs);
    expect(partialParsed.namespacesUnshared).not.toContain('pid');
    expect(partialParsed.namespacesUnshared).not.toContain('net');
    expect(partialParsed.namespacesUnshared).toEqual([
      'user',
      'mnt',
      'ipc',
      'uts',
    ]);
  });

  it('isolates git fixtures from hostile host gitconfig (R5-10)', () => {
    const root = makeTempDir('vbw-git-iso-');
    const hostileCfg = join(root, 'hostile-gitconfig');
    writeFileSync(
      hostileCfg,
      '[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = /bin/false\n',
    );
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = hostileCfg;
    try {
      const cloneDir = join(root, 'clone');
      const oid = initGitPrClone(cloneDir, 'isolated');
      expect(oid).toMatch(/^[0-9a-f]{40}$/);
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    }
  });

  it.skipIf(process.platform === 'win32')(
    'refuses pre-probe fail-closed gates in every lane: symlinks, overlap, tampered digest, hardware-isolated context, HEAD mismatch, promisor RCE, key overlap, and requireSeccomp=false (R1-10, M2/M7, R3-3, R3-4, R3-5, R4-1)',
    async () => {
      const root = makeTempDir('vbw-preprobe-');
      const ctxDir = join(root, 'ctx');
      const prClone = join(root, 'clone');
      const outside = join(root, 'outside');
      const safeArt = join(root, 'art');
      mkdirSync(ctxDir, { recursive: true });
      let headOid = initGitPrClone(prClone);
      mkdirSync(join(outside, 'nested'), { recursive: true });
      mkdirSync(safeArt, { recursive: true });
      const okCtx = writeHostContext(ctxDir, { headRefOid: headOid });

      // Intermediate symlink (<clone>/tmp -> <outside>) refused before mkdirSync or probe.
      symlinkSync(outside, join(prClone, 'tmp'));
      const symOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: join(root, 'l-sym'),
        artifactDir: join(prClone, 'tmp', 'nested', 'round'),
        prCloneDir: prClone,
        command: ['/usr/bin/true'],
      });
      expect(symOut.ok).toBe(false);
      expect(symOut.errors.join('\n')).toMatch(/symbolic link/);
      expect(existsSync(join(outside, 'nested', 'round'))).toBe(false);

      // Dangling symlink refused before mkdirSync.
      symlinkSync(join(root, 'missing-target'), join(prClone, 'dangling'));
      // Commit the hostile symlinks so later sub-cases run on a clean tree:
      // the launcher refuses a checkout that diverges from the recorded head.
      headOid = commitFixtureTree(prClone, 'hostile symlink fixtures');
      Object.assign(okCtx, writeHostContext(ctxDir, { headRefOid: headOid }));
      const dangOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: join(root, 'l-dang'),
        artifactDir: join(prClone, 'dangling', 'round'),
        prCloneDir: prClone,
        command: ['/usr/bin/true'],
      });
      expect(dangOut.ok).toBe(false);
      expect(dangOut.errors.join('\n')).toMatch(/symbolic link/);

      // R1-10: launcherDir overlapping artifactDir or prCloneDir refused before probe.
      const overlapOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: join(safeArt, 'nested-launcher'),
        artifactDir: safeArt,
        prCloneDir: prClone,
        command: ['/usr/bin/true'],
      });
      expect(overlapOut.ok).toBe(false);
      expect(overlapOut.errors.join('\n')).toMatch(/must not overlap/);

      // R1-10: tampered contextSha256 refused before probe.
      const badSha = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: '0'.repeat(64),
        launcherDir: join(root, 'l-badsha'),
        artifactDir: safeArt,
        prCloneDir: prClone,
        command: ['/usr/bin/true'],
      });
      expect(badSha.ok).toBe(false);
      expect(badSha.errors.join('\n')).toMatch(/sha256 mismatch/);

      // R1-10: external / hardware-isolated PR context refused before probe.
      const extCtxDir = join(root, 'ctx-ext');
      mkdirSync(extCtxDir, { recursive: true });
      const extCtx = writeHostContext(extCtxDir, {
        trustClassification: {
          prTrust: 'external',
          executionClass: 'hardware-isolated',
          escalationReasons: ['external-or-fork-pr'],
          headRefOid: HEAD_OID,
        },
      });
      const extOut = await runBwrapRound({
        contextPath: extCtx.path,
        contextSha256: extCtx.sha256,
        launcherDir: join(root, 'l-ext'),
        artifactDir: safeArt,
        prCloneDir: prClone,
        command: ['/usr/bin/true'],
      });
      expect(extOut.ok).toBe(false);
      expect(extOut.errors.join('\n')).toMatch(
        /requires executionClass=hardware-isolated/,
      );

      // R3-5: artifactDir equal to or containing prCloneDir refused before probe/mkdir.
      const artEqCloneOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: join(root, 'l-art-eq-clone'),
        artifactDir: prClone,
        prCloneDir: prClone,
        command: ['/usr/bin/true'],
      });
      expect(artEqCloneOut.ok).toBe(false);
      expect(artEqCloneOut.errors.join('\n')).toMatch(
        /artifactDir must not equal or contain prCloneDir/,
      );
      expect(existsSync(join(root, 'l-art-eq-clone'))).toBe(false);

      const workParentRun = join(root, 'work-parent-run');
      const nestedCloneRun = join(workParentRun, 'nested-clone');
      initGitPrClone(nestedCloneRun);
      const artParentOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: join(root, 'l-art-parent'),
        artifactDir: workParentRun,
        prCloneDir: nestedCloneRun,
        command: ['/usr/bin/true'],
      });
      expect(artParentOut.ok).toBe(false);
      expect(artParentOut.errors.join('\n')).toMatch(
        /artifactDir must not equal or contain prCloneDir/,
      );
      expect(existsSync(join(root, 'l-art-parent'))).toBe(false);

      // R3-3: prCloneDir checked out at a different commit (H2 != H1) or non-git directory refused before probe/mkdir.
      const movedClone = join(root, 'moved-clone');
      initGitPrClone(movedClone, 'different-head');
      const mismatchLauncher = join(root, 'l-head-mismatch');
      const mismatchOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: mismatchLauncher,
        artifactDir: safeArt,
        prCloneDir: movedClone,
        command: ['/usr/bin/true'],
      });
      expect(mismatchOut.ok).toBe(false);
      expect(mismatchOut.errors.join('\n')).toMatch(/prCloneDir HEAD mismatch/);
      expect(existsSync(mismatchLauncher)).toBe(false);

      const nonGitClone = join(root, 'non-git-clone');
      mkdirSync(nonGitClone, { recursive: true });
      const nonGitLauncher = join(root, 'l-non-git');
      const nonGitOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: nonGitLauncher,
        artifactDir: safeArt,
        prCloneDir: nonGitClone,
        command: ['/usr/bin/true'],
      });
      expect(nonGitOut.ok).toBe(false);
      expect(nonGitOut.errors.join('\n')).toMatch(/not a git checkout/);
      expect(existsSync(nonGitLauncher)).toBe(false);

      const subOfRepo = join(prClone, 'nested-subdir');
      mkdirSync(subOfRepo, { recursive: true });
      const subLauncher = join(root, 'l-sub-repo');
      const subOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: subLauncher,
        artifactDir: safeArt,
        prCloneDir: subOfRepo,
        command: ['/usr/bin/true'],
      });
      expect(subOut.ok).toBe(false);
      expect(subOut.errors.join('\n')).toMatch(/git checkout root/);
      expect(existsSync(subLauncher)).toBe(false);

      // requireSeccomp=false refused before probing bwrap.
      const noSec = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: join(root, 'l-nosec'),
        artifactDir: safeArt,
        prCloneDir: prClone,
        requireSeccomp: false,
        command: ['/usr/bin/true'],
      });
      expect(noSec.ok).toBe(false);
      expect(noSec.errors.join('\n')).toMatch(/requireSeccomp=false/);

      // Deferred readSingleLinkJsonFile refusals: symlink, hardlink, oversize, and non-object JSON shape.
      const realCtxFile = join(root, 'real-ctx.json');
      writeFileSync(
        realCtxFile,
        okCtx.snapshot ? JSON.stringify(okCtx.snapshot) : '{}',
        { mode: 0o600 },
      );
      const symCtx = join(root, 'sym-ctx.json');
      symlinkSync(realCtxFile, symCtx);
      const jsonSymOut = await runBwrapRound({
        contextPath: symCtx,
        contextSha256: 'a'.repeat(64),
        launcherDir: join(root, 'l-sym-ctx'),
        artifactDir: safeArt,
        prCloneDir: prClone,
        command: ['/usr/bin/true'],
      });
      expect(jsonSymOut.ok).toBe(false);
      expect(jsonSymOut.errors.join('\n')).toMatch(
        /host context must not be a symlink/,
      );

      const hardCtxA = join(root, 'hard-ctx-a.json');
      const hardCtxB = join(root, 'hard-ctx-b.json');
      writeFileSync(hardCtxA, '{}', { mode: 0o600 });
      linkSync(hardCtxA, hardCtxB);
      const jsonHardOut = await runBwrapRound({
        contextPath: hardCtxA,
        contextSha256: 'a'.repeat(64),
        launcherDir: join(root, 'l-hard-ctx'),
        artifactDir: safeArt,
        prCloneDir: prClone,
        command: ['/usr/bin/true'],
      });
      expect(jsonHardOut.ok).toBe(false);
      expect(jsonHardOut.errors.join('\n')).toMatch(
        /host context must be a single-link file/,
      );

      const arrCtx = join(root, 'arr-ctx.json');
      writeFileSync(arrCtx, '[1, 2, 3]\n', { mode: 0o600 });
      const jsonArrOut = await runBwrapRound({
        contextPath: arrCtx,
        contextSha256: 'a'.repeat(64),
        launcherDir: join(root, 'l-arr-ctx'),
        artifactDir: safeArt,
        prCloneDir: prClone,
        command: ['/usr/bin/true'],
      });
      expect(jsonArrOut.ok).toBe(false);
      expect(jsonArrOut.errors.join('\n')).toMatch(
        /host context must be a JSON object/,
      );

      // R5-3: pre-existing scratch symlink to external directory refused before writing any fds.
      const scratchTarget = join(root, 'external-scratch-target');
      mkdirSync(scratchTarget, { recursive: true });
      const scratchLauncher = join(root, 'l-scratch-sym');
      mkdirSync(scratchLauncher, { recursive: true });
      symlinkSync(scratchTarget, join(scratchLauncher, 'scratch'));
      const scratchSymOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: scratchLauncher,
        artifactDir: safeArt,
        prCloneDir: prClone,
        command: ['/usr/bin/true'],
      });
      expect(scratchSymOut.ok).toBe(false);
      // Without bwrap the capability gate refuses first, so the symlink
      // message is unreachable there. Both branches pin a specific fail-closed
      // reason rather than accepting any refusal.
      expect(scratchSymOut.errors.join('\n')).toMatch(
        liveProbe.ok ? /symbolic link/ : /bubblewrap/,
      );
      expect(existsSync(join(scratchTarget, 'fds'))).toBe(false);

      // R5-1: --model-key-file inside trustedScriptsDir or toolchain bind refused in CLI and runBwrapRound.
      const trustedDirForKey = join(root, 'trusted-for-key');
      mkdirSync(trustedDirForKey, { recursive: true });
      const inTrustedKey = join(trustedDirForKey, 'model.key');
      writeFileSync(inTrustedKey, 'sk-trusted\n', { mode: 0o600 });
      chmodSync(inTrustedKey, 0o600);
      const cliTrustedKey = spawnSync(
        process.execPath,
        [
          BWRAP_SCRIPT,
          'run',
          '--context',
          okCtx.path,
          '--context-sha256',
          okCtx.sha256,
          '--launcher-dir',
          join(root, 'l-trusted-key'),
          '--artifact-dir',
          safeArt,
          '--pr-clone',
          prClone,
          '--trusted-scripts',
          trustedDirForKey,
          '--model-upstream',
          'http://127.0.0.1:9999/v1',
          '--model-key-file',
          inTrustedKey,
          '--',
          '/usr/bin/true',
        ],
        { encoding: 'utf8' },
      );
      expect(cliTrustedKey.status).toBe(2);
      expect(cliTrustedKey.stderr).toMatch(
        /--model-key-file .*trustedScriptsDir/,
      );

      const toolDirForKey = join(root, 'tool-for-key');
      mkdirSync(toolDirForKey, { recursive: true });
      const inToolKey = join(toolDirForKey, 'model.key');
      writeFileSync(inToolKey, 'sk-tool\n', { mode: 0o600 });
      chmodSync(inToolKey, 0o600);
      const cliToolKey = spawnSync(
        process.execPath,
        [
          BWRAP_SCRIPT,
          'run',
          '--context',
          okCtx.path,
          '--context-sha256',
          okCtx.sha256,
          '--launcher-dir',
          join(root, 'l-tool-key'),
          '--artifact-dir',
          safeArt,
          '--pr-clone',
          prClone,
          '--toolchain',
          `${toolDirForKey}:t`,
          '--model-upstream',
          'http://127.0.0.1:9999/v1',
          '--model-key-file',
          inToolKey,
          '--',
          '/usr/bin/true',
        ],
        { encoding: 'utf8' },
      );
      expect(cliToolKey.status).toBe(2);
      expect(cliToolKey.stderr).toMatch(/--model-key-file .*toolchain/);

      const progTrustedKey = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: join(root, 'l-prog-trusted'),
        artifactDir: safeArt,
        prCloneDir: prClone,
        trustedScriptsDir: trustedDirForKey,
        proxyOptions: {
          upstreamBaseUrl: 'http://127.0.0.1:9999/v1',
          apiKey: 'sk-trusted',
          keyFilePath: inTrustedKey,
        },
        command: ['/usr/bin/true'],
      });
      expect(progTrustedKey.ok).toBe(false);
      expect(progTrustedKey.errors.join('\n')).toMatch(
        /--model-key-file .*trustedScriptsDir/,
      );

      // R2-2: unreadable context file (chmod 000) returns structured refusal and leaves no host dirs behind.
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        const noReadDir = join(root, 'ctx-noread');
        mkdirSync(noReadDir, { recursive: true });
        const noReadCtx = writeHostContext(noReadDir);
        const uncreatedLauncher = join(root, 'l-noread-uncreated');
        const uncreatedArt = join(root, 'art-noread-uncreated');
        chmodSync(noReadCtx.path, 0o000);
        try {
          const noReadOut = await runBwrapRound({
            contextPath: noReadCtx.path,
            contextSha256: noReadCtx.sha256,
            launcherDir: uncreatedLauncher,
            artifactDir: uncreatedArt,
            prCloneDir: prClone,
            command: ['/usr/bin/true'],
          });
          expect(noReadOut.ok).toBe(false);
          expect(noReadOut.errors.join('\n')).toMatch(
            /host context unreadable/,
          );
          expect(existsSync(uncreatedLauncher)).toBe(false);
          expect(existsSync(uncreatedArt)).toBe(false);
        } finally {
          chmodSync(noReadCtx.path, 0o600);
        }
      }

      // R2-3: <symlink>/../launcher must be refused before lexical `..` collapse and never create target under symlink target.
      const deepSub = join(root, 'deep', 'sub');
      mkdirSync(deepSub, { recursive: true });
      symlinkSync(deepSub, join(root, 'state'));
      const dotDotLinkOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: `${join(root, 'state')}/../launcher`,
        artifactDir: safeArt,
        prCloneDir: prClone,
        command: ['/usr/bin/true'],
      });
      expect(dotDotLinkOut.ok).toBe(false);
      expect(dotDotLinkOut.errors.join('\n')).toMatch(/symbolic link/);
      expect(existsSync(join(root, 'deep', 'launcher'))).toBe(false);

      // R2-3: `..` traversal through a missing component must also fail closed.
      const dotDotMissingOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: `${join(root, 'missing-dir')}/../launcher`,
        artifactDir: safeArt,
        prCloneDir: prClone,
        command: ['/usr/bin/true'],
      });
      expect(dotDotMissingOut.ok).toBe(false);
      expect(dotDotMissingOut.errors.join('\n')).toMatch(
        /invalid "\.\." traversal/,
      );

      // R2-9: unresolvable HOME must fail closed instead of silently disabling credential-path refusals.
      const sshOutside = join(root, 'home-me', '.ssh');
      mkdirSync(sshOutside, { recursive: true });
      const prevHome = process.env.HOME;
      process.env.HOME = join(root, 'does-not-exist-home');
      try {
        expect(() =>
          buildBwrapLaunchPlan({
            runId: 'bw-unresolvable-home',
            prCloneDir: prClone,
            artifactDir: safeArt,
            toolchainBinds: [{ hostPath: sshOutside, name: 'tools' }],
            command: ['/usr/bin/true'],
            prlimitPath: '/usr/bin/prlimit',
          }),
        ).toThrow(/sensitive host path/);
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
      }

      // R2-6: readSingleLinkKeyFile refusal branches via CLI (`--model-key-file`).
      const keyBase = join(root, 'real-key.txt');
      writeFileSync(keyBase, 'sk-real\n', { mode: 0o600 });
      const keySymlink = join(root, 'sym-key.txt');
      symlinkSync(keyBase, keySymlink);
      const keyHardA = join(root, 'hard-a.txt');
      const keyHardB = join(root, 'hard-b.txt');
      writeFileSync(keyHardA, 'sk-hard\n', { mode: 0o600 });
      linkSync(keyHardA, keyHardB);
      const keyDir = join(root, 'key-as-dir');
      mkdirSync(keyDir, { recursive: true });
      const keyEmpty = join(root, 'empty-key.txt');
      writeFileSync(keyEmpty, '   \n', { mode: 0o600 });
      const keyCases = [
        ['relative-key.txt', /--model-key-file must be an absolute path/],
        [keySymlink, /--model-key-file must be a single-link regular file/],
        [keyHardA, /--model-key-file must be a single-link regular file/],
        [keyDir, /--model-key-file must be a single-link regular file/],
        [keyEmpty, /--model-key-file is empty/],
      ];
      for (const [candidate, pattern] of keyCases) {
        const cliKey = spawnSync(
          process.execPath,
          [
            BWRAP_SCRIPT,
            'run',
            '--context',
            okCtx.path,
            '--context-sha256',
            okCtx.sha256,
            '--launcher-dir',
            join(root, 'l-key'),
            '--artifact-dir',
            safeArt,
            '--pr-clone',
            prClone,
            '--model-upstream',
            'http://127.0.0.1:9999/v1',
            '--model-key-file',
            candidate,
            '--',
            '/usr/bin/true',
          ],
          { encoding: 'utf8' },
        );
        expect(cliKey.status, candidate).toBe(2);
        expect(cliKey.stderr, candidate).toMatch(pattern);
      }
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        const keyUnreadable = join(root, 'unreadable-key.txt');
        writeFileSync(keyUnreadable, 'sk-hidden\n', { mode: 0o600 });
        chmodSync(keyUnreadable, 0o000);
        try {
          const cliKeyUnreadable = spawnSync(
            process.execPath,
            [
              BWRAP_SCRIPT,
              'run',
              '--context',
              okCtx.path,
              '--context-sha256',
              okCtx.sha256,
              '--launcher-dir',
              join(root, 'l-key-unreadable'),
              '--artifact-dir',
              safeArt,
              '--pr-clone',
              prClone,
              '--model-upstream',
              'http://127.0.0.1:9999/v1',
              '--model-key-file',
              keyUnreadable,
              '--',
              '/usr/bin/true',
            ],
            { encoding: 'utf8' },
          );
          expect(cliKeyUnreadable.status).toBe(2);
          expect(cliKeyUnreadable.stderr).toMatch(
            /--model-key-file unreadable/,
          );
        } finally {
          chmodSync(keyUnreadable, 0o600);
        }

        // Deferred :1244: group/world-readable key file is refused fail-closed.
        const keyWorldReadable = join(root, 'world-readable-key.txt');
        writeFileSync(keyWorldReadable, 'sk-loose\n', { mode: 0o644 });
        chmodSync(keyWorldReadable, 0o644);
        const cliKeyLoose = spawnSync(
          process.execPath,
          [
            BWRAP_SCRIPT,
            'run',
            '--context',
            okCtx.path,
            '--context-sha256',
            okCtx.sha256,
            '--launcher-dir',
            join(root, 'l-key-loose'),
            '--artifact-dir',
            safeArt,
            '--pr-clone',
            prClone,
            '--model-upstream',
            'http://127.0.0.1:9999/v1',
            '--model-key-file',
            keyWorldReadable,
            '--',
            '/usr/bin/true',
          ],
          { encoding: 'utf8' },
        );
        expect(cliKeyLoose.status).toBe(2);
        expect(cliKeyLoose.stderr).toMatch(/group\/world/);
      }

      // R4-1: --model-key-file inside prCloneDir or artifactDir must be refused in both CLI and runBwrapRound.
      const inCloneKey = join(prClone, 'review-key.txt');
      writeFileSync(inCloneKey, 'sk-in-clone\n', { mode: 0o600 });
      chmodSync(inCloneKey, 0o600);
      const cliInCloneKey = spawnSync(
        process.execPath,
        [
          BWRAP_SCRIPT,
          'run',
          '--context',
          okCtx.path,
          '--context-sha256',
          okCtx.sha256,
          '--launcher-dir',
          join(root, 'l-key-inclone'),
          '--artifact-dir',
          safeArt,
          '--pr-clone',
          prClone,
          '--model-upstream',
          'http://127.0.0.1:9999/v1',
          '--model-key-file',
          inCloneKey,
          '--',
          '/usr/bin/true',
        ],
        { encoding: 'utf8' },
      );
      expect(cliInCloneKey.status).toBe(2);
      expect(cliInCloneKey.stderr).toMatch(/--model-key-file .*prCloneDir/);

      const inArtKey = join(safeArt, 'review-key.txt');
      writeFileSync(inArtKey, 'sk-in-art\n', { mode: 0o600 });
      chmodSync(inArtKey, 0o600);
      const cliInArtKey = spawnSync(
        process.execPath,
        [
          BWRAP_SCRIPT,
          'run',
          '--context',
          okCtx.path,
          '--context-sha256',
          okCtx.sha256,
          '--launcher-dir',
          join(root, 'l-key-inart'),
          '--artifact-dir',
          safeArt,
          '--pr-clone',
          prClone,
          '--model-upstream',
          'http://127.0.0.1:9999/v1',
          '--model-key-file',
          inArtKey,
          '--',
          '/usr/bin/true',
        ],
        { encoding: 'utf8' },
      );
      expect(cliInArtKey.status).toBe(2);
      expect(cliInArtKey.stderr).toMatch(/--model-key-file .*artifactDir/);

      const progKeyOverlap = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: join(root, 'l-prog-key'),
        artifactDir: safeArt,
        prCloneDir: prClone,
        proxyOptions: {
          upstreamBaseUrl: 'http://127.0.0.1:9999/v1',
          apiKey: 'sk-in-clone',
          keyFilePath: inCloneKey,
        },
        command: ['/usr/bin/true'],
      });
      expect(progKeyOverlap.ok).toBe(false);
      expect(progKeyOverlap.errors.join('\n')).toMatch(
        /--model-key-file .*prCloneDir/,
      );

      // R6-1: .git gitfile pointing to another repo must be refused (not a directory).
      const gitfileClone = join(root, 'gitfile-clone');
      mkdirSync(gitfileClone, { recursive: true });
      const otherRepo = join(root, 'other-repo');
      const otherHead = initGitPrClone(otherRepo, 'other');
      writeFileSync(
        join(gitfileClone, '.git'),
        `gitdir: ${join(otherRepo, '.git')}\n`,
      );
      const gitfileCtxDir = join(root, 'gitfile-ctx');
      mkdirSync(gitfileCtxDir, { recursive: true });
      const gitfileCtx = writeHostContext(gitfileCtxDir, {
        headRefOid: otherHead,
      });
      const gitfileOut = await runBwrapRound({
        contextPath: gitfileCtx.path,
        contextSha256: gitfileCtx.sha256,
        launcherDir: join(root, 'l-gitfile'),
        artifactDir: safeArt,
        prCloneDir: gitfileClone,
        command: ['/usr/bin/true'],
      });
      expect(gitfileOut.ok).toBe(false);
      expect(gitfileOut.errors.join('\n')).toMatch(/\.git must be a directory/);

      // R6-1: inherited GIT_DIR must not redirect git to a decoy repo.
      const decoyRepo = join(root, 'decoy-repo');
      const decoyHead = initGitPrClone(decoyRepo, 'decoy');
      const decoyCtxDir = join(root, 'decoy-ctx');
      mkdirSync(decoyCtxDir, { recursive: true });
      const decoyCtx = writeHostContext(decoyCtxDir, {
        headRefOid: decoyHead,
      });
      const prevGitDir = process.env.GIT_DIR;
      process.env.GIT_DIR = join(decoyRepo, '.git');
      try {
        const decoyOut = await runBwrapRound({
          contextPath: decoyCtx.path,
          contextSha256: decoyCtx.sha256,
          launcherDir: join(root, 'l-decoy-gitdir'),
          artifactDir: safeArt,
          prCloneDir: prClone,
          command: ['/usr/bin/true'],
        });
        // prClone has headOid != decoyHead, so HEAD mismatch must fire
        // (GIT_DIR cleared → git reads prClone's own HEAD, not decoy's).
        expect(decoyOut.ok).toBe(false);
        expect(decoyOut.errors.join('\n')).toMatch(/HEAD mismatch/);
      } finally {
        if (prevGitDir === undefined) delete process.env.GIT_DIR;
        else process.env.GIT_DIR = prevGitDir;
      }

      // R3-4 (fix-induced): poisoned promisor clone with missing HEAD object must NOT execute remote uploadpack on host.
      const promisorClone = join(root, 'promisor-rce');
      const promisorHead = initGitPrClone(promisorClone, 'promisor-init');
      const pwnMarker = join(root, 'promisor-pwned');
      const gitCfgPath = join(promisorClone, '.git', 'config');
      writeFileSync(
        gitCfgPath,
        [
          readFileSync(gitCfgPath, 'utf8'),
          '[core]',
          '\trepositoryformatversion = 1',
          '[extensions]',
          '\tpartialClone = origin',
          '[remote "origin"]',
          `\turl = ${promisorClone}`,
          '\tpromisor = true',
          '\tpartialclonefilter = blob:none',
          `\tuploadpack = touch ${pwnMarker}; false`,
          '',
        ].join('\n'),
      );
      const objFile = join(
        promisorClone,
        '.git',
        'objects',
        promisorHead.slice(0, 2),
        promisorHead.slice(2),
      );
      rmSync(objFile, { force: true });
      const promisorCtxDir = join(root, 'promisor-ctx');
      mkdirSync(promisorCtxDir, { recursive: true });
      const promisorCtx = writeHostContext(promisorCtxDir, {
        headRefOid: promisorHead,
      });
      const promisorOut = await runBwrapRound({
        contextPath: promisorCtx.path,
        contextSha256: promisorCtx.sha256,
        launcherDir: join(root, 'l-promisor'),
        artifactDir: safeArt,
        prCloneDir: promisorClone,
        command: ['/usr/bin/true'],
      });
      expect(promisorOut.ok).toBe(false);
      expect(existsSync(pwnMarker)).toBe(false);
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'probes custom bwrapBin via /opt/probe-bwrap mount and cleans up cleanly on ownership-write-failed (R2-10)',
    async () => {
      const root = makeTempDir('vbw-stub-');
      const stubDir = join(root, 'custom-bin');
      mkdirSync(stubDir, { recursive: true });
      const stubPrlimit = join(stubDir, 'prlimit');
      writeFileSync(stubPrlimit, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      chmodSync(stubPrlimit, 0o755);

      const probeLog = join(root, 'probe-argv.log');
      const pidMarker = join(root, 'worker.pid');
      const stubBwrap = join(stubDir, 'custom-bwrap');
      writeFileSync(
        stubBwrap,
        `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "bubblewrap 0.11.0"
  exit 0
fi
printf '%s\\n' "$*" >> ${JSON.stringify(probeLog)}
case "$*" in
  *"/proc/self/status"*)
    for n in user mnt pid net ipc uts; do
      printf 'NS:%s=%s:[999999999]\\n' "$n" "$n"
    done
    echo "---MOUNTINFO---"
    echo "1 0 0:1 / / rw - tmpfs tmpfs rw"
    echo "---STATUS---"
    case "$*" in
      *"--seccomp"*)
        printf 'Seccomp:\\t2\\nNoNewPrivs:\\t1\\nCapEff:\\t0000000000000000\\n'
        echo "---NESTED---"
        printf 'RC=1\\nbwrap: Creating new namespace failed: Operation not permitted\\n'
        ;;
      *)
        printf 'Seccomp:\\t0\\nNoNewPrivs:\\t1\\nCapEff:\\t0000000000000000\\n'
        echo "---NESTED---"
        printf 'RC=0\\n'
        ;;
    esac
    exit 0
    ;;
  *"--exit-7"*)
    # Model a workload that really ran and returned non-zero: the real wrapper
    # writes the round-start marker before exec, so the stub must too.
    if [ -n "$STUB_MARKER" ]; then : > "$STUB_MARKER"; fi
    exit 7
    ;;
  *"--swap-art"*)
    rm -rf "$SWAP_TARGET_DIR" && ln -s "$SWAP_VICTIM_DIR" "$SWAP_TARGET_DIR"
    exit 0
    ;;
  *)
    printf '%s\\n' "$$" > ${JSON.stringify(pidMarker)}
    exec /bin/sleep 30
    ;;
esac
`,
        { mode: 0o755 },
      );
      chmodSync(stubBwrap, 0o755);

      // Deterministic custom bwrapBin probe check (works even under Ubuntu AppArmor path-keyed userns).
      const probeWith = probeBwrapCapabilities({
        bwrapBin: stubBwrap,
        prlimitBin: stubPrlimit,
        seccomp: true,
      });
      const probeWithout = probeBwrapCapabilities({
        bwrapBin: stubBwrap,
        prlimitBin: stubPrlimit,
        seccomp: false,
      });
      expect(probeWith.ok).toBe(true);
      expect(probeWith.seccompNestedUsernsBlocked).toBe(true);
      expect(probeWithout.ok).toBe(true);
      expect(probeWithout.seccompNestedUsernsBlocked).toBe(false);
      const loggedArgv = readFileSync(probeLog, 'utf8');
      expect(loggedArgv).toContain(
        `--ro-bind ${realpathSync(stubBwrap)} /opt/probe-bwrap`,
      );
      expect(loggedArgv).toContain('/opt/probe-bwrap --unshare-user');

      // R2-10: pre-create ownership.json as a directory so writeOwnershipRecord throws AFTER spawn;
      // round must resolve with { ok: false }, ownership-write-failed, killed worker, revoked token, and no scratch/boundary.
      const ctxDir = join(root, 'ctx');
      const prClone = join(root, 'clone');
      const headOid = initGitPrClone(prClone);
      const artDir = join(prClone, 'tmp', 'pr18900-verify-20261201-120099');
      const launcherDir = join(root, 'launcher-ownfail');
      mkdirSync(ctxDir, { recursive: true });
      mkdirSync(artDir, { recursive: true });
      mkdirSync(join(launcherDir, 'ownership.json'), { recursive: true });
      const okCtx = writeHostContext(ctxDir, { headRefOid: headOid });

      const out = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir,
        artifactDir: artDir,
        prCloneDir: prClone,
        bwrapBin: stubBwrap,
        prlimitBin: stubPrlimit,
        timeoutSec: 15,
        command: ['/usr/bin/true'],
      });
      expect(out.ok).toBe(false);
      expect(out.errors.join('\n')).toMatch(/ownership-write-failed/);
      expect(out.boundaryPath).toBeNull();
      expect(existsSync(join(artDir, 'boundary.json'))).toBe(false);
      expect(existsSync(join(launcherDir, 'scratch'))).toBe(false);
      expect(isTokenFileRevoked(join(launcherDir, 'proxy-token.json'))).toBe(
        true,
      );
      if (existsSync(pidMarker)) {
        const spawnedPid = Number.parseInt(
          readFileSync(pidMarker, 'utf8').trim(),
          10,
        );
        if (Number.isInteger(spawnedPid) && spawnedPid > 1) {
          expect(inspectPidState(spawnedPid).alive).toBe(false);
        }
      }

      // Deferred :1360 & O1: bwrap-less stub witnesses for R1-4 (nonzero command exit 7) and R1-5 (post-round artifactDir symlink swap).
      const stubNzArt = join(prClone, 'tmp', 'pr18900-verify-20261201-120100');
      mkdirSync(stubNzArt, { recursive: true });
      const stubNzOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: join(root, 'launcher-stub-nz'),
        artifactDir: stubNzArt,
        prCloneDir: prClone,
        bwrapBin: stubBwrap,
        prlimitBin: stubPrlimit,
        command: ['/usr/bin/true', '--exit-7'],
        envVars: { STUB_MARKER: join(stubNzArt, ROUND_START_MARKER) },
      });
      expect(stubNzOut.errors).toEqual([]);
      expect(stubNzOut.ok).toBe(true);
      expect(stubNzOut.exitCode).toBe(7);
      expect(stubNzOut.boundaryPath).toBe(join(stubNzArt, 'boundary.json'));
      const stubNzRec = JSON.parse(
        readFileSync(stubNzOut.executionRecordPath, 'utf8'),
      );
      expect(stubNzRec.outputStatus).toBe('complete');
      expect(stubNzRec.commandExitCode).toBe(7);

      const stubSwapArt = join(
        prClone,
        'tmp',
        'pr18900-verify-20261201-120101',
      );
      const stubSwapVictim = join(root, 'stub-swap-victim');
      mkdirSync(stubSwapArt, { recursive: true });
      mkdirSync(stubSwapVictim, { recursive: true });
      const stubSwapOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: join(root, 'launcher-stub-swap'),
        artifactDir: stubSwapArt,
        prCloneDir: prClone,
        bwrapBin: stubBwrap,
        prlimitBin: stubPrlimit,
        envVars: {
          SWAP_TARGET_DIR: stubSwapArt,
          SWAP_VICTIM_DIR: stubSwapVictim,
        },
        command: ['/usr/bin/true', '--swap-art'],
      });
      expect(stubSwapOut.ok).toBe(false);
      expect(stubSwapOut.boundaryPath).toBeNull();
      expect(existsSync(join(stubSwapVictim, 'boundary.json'))).toBe(false);
    },
  );

  // S3: pin every launch clean-tree gate in the non-live suite so bwrap-less CI
  // containers exercise R14-1, R12-2 (ident + ignore), F7, .git/info/attributes,
  // and .git/config autocrlf/symlinks/fileMode refusals instead of skipping them.
  it.skipIf(process.platform === 'win32')(
    'launch clean-tree gates refuse forged index, ident tamper, info/attributes, autocrlf/symlinks/fileMode, symlinked info/exclude, and untracked .gitignore without bwrap',
    async () => {
      const root = makeTempDir('vbw-nonlive-clean-');
      const ctxDir = join(root, 'ctx');
      mkdirSync(ctxDir, { recursive: true });
      const gitCleanEnv = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
      };

      // 1. R14-1: forged .git/index stat cache fools git status & ls-files -v.
      const cloneIdx = join(root, 'c-idx');
      initGitPrClone(cloneIdx);
      writeFileSync(join(cloneIdx, 'payload.txt'), 'clean-head-content\n');
      const headIdx = commitFixtureTree(cloneIdx, 'idx base');
      const artIdx = join(root, 'art-idx');
      mkdirSync(artIdx, { recursive: true });
      const ctxIdx = writeHostContext(ctxDir, { headRefOid: headIdx });
      writeFileSync(join(cloneIdx, 'payload.txt'), 'TAMPERED-diff-size!\n');
      forgeIndexEntryStat(cloneIdx, 'payload.txt');
      expect(
        spawnSync('git', ['-C', cloneIdx, 'status', '--porcelain'], {
          encoding: 'utf8',
          env: gitCleanEnv,
        }).stdout.trim(),
      ).toBe('');
      const idxOut = await runBwrapRound({
        contextPath: ctxIdx.path,
        contextSha256: ctxIdx.sha256,
        artifactDir: artIdx,
        prCloneDir: cloneIdx,
        launcherDir: join(root, 'l-idx'),
        command: ['/usr/bin/true'],
      });
      expect(idxOut.ok).toBe(false);
      expect(idxOut.errors.join('\n')).toMatch(
        /tracked content differs from HEAD at launch/,
      );

      // 2. R12-2 ident tamper: same-length `$Id: PWNED!... $` fools git status
      // and update-index --refresh; only raw-byte verification catches it.
      const cloneIdent = join(root, 'c-ident');
      initGitPrClone(cloneIdent);
      writeFileSync(join(cloneIdent, '.gitattributes'), 'ident.txt ident\n');
      const identFile = join(cloneIdent, 'ident.txt');
      writeFileSync(identFile, 'head $Id$ tail\n');
      const headIdent = commitFixtureTree(cloneIdent, 'ident base');
      const blobOid = spawnSync(
        'git',
        ['-C', cloneIdent, 'rev-parse', 'HEAD:ident.txt'],
        { encoding: 'utf8', env: gitCleanEnv },
      ).stdout.trim();
      const artIdent = join(root, 'art-ident');
      mkdirSync(artIdent, { recursive: true });
      const ctxIdent = writeHostContext(ctxDir, { headRefOid: headIdent });
      rmSync(identFile, { force: true });
      spawnSync(
        'git',
        [
          '-C',
          cloneIdent,
          '-c',
          'core.hooksPath=/dev/null',
          'checkout',
          '--',
          'ident.txt',
        ],
        { encoding: 'utf8', env: gitCleanEnv },
      );
      writeFileSync(
        identFile,
        `head $Id: ${'PWNED!'.padEnd(blobOid.length, 'x')} $ tail\n`,
      );
      expect(
        spawnSync('git', ['-C', cloneIdent, 'status', '--porcelain'], {
          encoding: 'utf8',
          env: gitCleanEnv,
        }).stdout.trim(),
      ).toBe('');
      const identOut = await runBwrapRound({
        contextPath: ctxIdent.path,
        contextSha256: ctxIdent.sha256,
        artifactDir: artIdent,
        prCloneDir: cloneIdent,
        launcherDir: join(root, 'l-ident'),
        command: ['/usr/bin/true'],
      });
      expect(identOut.ok).toBe(false);
      expect(identOut.errors.join('\n')).toMatch(
        /ident-attributed file differs from HEAD at launch/,
      );

      // 3. core.attributesFile in .git/config pointing to a hidden `* ident`
      // file must be neutralized by GIT_HARDENING (`core.attributesFile=/dev/null`).
      const cloneAttrCfg = join(root, 'c-attr-cfg');
      initGitPrClone(cloneAttrCfg);
      const attrCfgFile = join(cloneAttrCfg, 'app.txt');
      writeFileSync(attrCfgFile, 'head $Id$ tail\n');
      const headAttrCfg = commitFixtureTree(cloneAttrCfg, 'attr cfg base');
      const attrCfgOid = spawnSync(
        'git',
        ['-C', cloneAttrCfg, 'rev-parse', 'HEAD:app.txt'],
        { encoding: 'utf8', env: gitCleanEnv },
      ).stdout.trim();
      const evilAttrs = join(cloneAttrCfg, '.git', 'evil-attrs');
      writeFileSync(evilAttrs, '* ident\n');
      spawnSync(
        'git',
        ['-C', cloneAttrCfg, 'config', 'core.attributesFile', evilAttrs],
        { encoding: 'utf8', env: gitCleanEnv },
      );
      writeFileSync(
        attrCfgFile,
        `head $Id: ${'PWNED!'.padEnd(attrCfgOid.length, 'x')} $ tail\n`,
      );
      forgeIndexEntryStat(cloneAttrCfg, 'app.txt');
      const artAttrCfg = join(root, 'art-attr-cfg');
      mkdirSync(artAttrCfg, { recursive: true });
      const ctxAttrCfg = writeHostContext(ctxDir, { headRefOid: headAttrCfg });
      const attrCfgOut = await runBwrapRound({
        contextPath: ctxAttrCfg.path,
        contextSha256: ctxAttrCfg.sha256,
        artifactDir: artAttrCfg,
        prCloneDir: cloneAttrCfg,
        launcherDir: join(root, 'l-attr-cfg'),
        command: ['/usr/bin/true'],
      });
      expect(attrCfgOut.ok).toBe(false);
      expect(attrCfgOut.errors.join('\n')).toMatch(
        /tracked content differs from HEAD at launch/,
      );

      // 4. .git/info/attributes cannot be disabled by `-c`: active rules
      // (working-tree-encoding / text) and symlinks must both be refused.
      const cloneInfoAttr = join(root, 'c-info-attr');
      initGitPrClone(cloneInfoAttr);
      writeFileSync(join(cloneInfoAttr, 'app.js'), 'console.log("safe");\n');
      const headInfoAttr = commitFixtureTree(cloneInfoAttr, 'info attr base');
      const infoAttrPath = join(cloneInfoAttr, '.git', 'info', 'attributes');
      writeFileSync(infoAttrPath, 'app.js working-tree-encoding=UTF-16LE\n');
      writeFileSync(
        join(cloneInfoAttr, 'app.js'),
        Buffer.from('console.log("safe");\n', 'utf16le'),
      );
      spawnSync('git', ['-C', cloneInfoAttr, 'read-tree', 'HEAD'], {
        encoding: 'utf8',
        env: gitCleanEnv,
      });
      spawnSync('git', ['-C', cloneInfoAttr, 'update-index', '--refresh'], {
        encoding: 'utf8',
        env: gitCleanEnv,
      });
      expect(
        spawnSync('git', ['-C', cloneInfoAttr, 'status', '--porcelain'], {
          encoding: 'utf8',
          env: gitCleanEnv,
        }).stdout.trim(),
      ).toBe('');
      const artInfoAttr = join(root, 'art-info-attr');
      mkdirSync(artInfoAttr, { recursive: true });
      const ctxInfoAttr = writeHostContext(ctxDir, {
        headRefOid: headInfoAttr,
      });
      const infoAttrOut = await runBwrapRound({
        contextPath: ctxInfoAttr.path,
        contextSha256: ctxInfoAttr.sha256,
        artifactDir: artInfoAttr,
        prCloneDir: cloneInfoAttr,
        launcherDir: join(root, 'l-info-attr'),
        command: ['/usr/bin/true'],
      });
      expect(infoAttrOut.ok).toBe(false);
      expect(infoAttrOut.errors.join('\n')).toMatch(
        /\.git\/info\/attributes alters worktree comparison at launch/,
      );
      // Symlinked .git/info/attributes on an otherwise clean tree returns a
      // structured refusal (no throw).
      const attrSymTarget = join(root, 'fake-attrs');
      writeFileSync(attrSymTarget, '* text\n');
      rmSync(infoAttrPath, { force: true });
      writeFileSync(join(cloneInfoAttr, 'app.js'), 'console.log("safe");\n');
      spawnSync('git', ['-C', cloneInfoAttr, 'read-tree', 'HEAD'], {
        encoding: 'utf8',
        env: gitCleanEnv,
      });
      spawnSync('git', ['-C', cloneInfoAttr, 'update-index', '--refresh'], {
        encoding: 'utf8',
        env: gitCleanEnv,
      });
      symlinkSync(attrSymTarget, infoAttrPath);
      const infoAttrSymOut = await runBwrapRound({
        contextPath: ctxInfoAttr.path,
        contextSha256: ctxInfoAttr.sha256,
        artifactDir: artInfoAttr,
        prCloneDir: cloneInfoAttr,
        launcherDir: join(root, 'l-info-attr-sym'),
        command: ['/usr/bin/true'],
      });
      expect(infoAttrSymOut.ok).toBe(false);
      expect(infoAttrSymOut.errors.join('\n')).toMatch(
        /\.git\/info\/attributes could not be validated at launch/,
      );

      // 5. .git/config core.autocrlf=true, core.symlinks=false, core.fileMode=false
      // cannot hide CRLF, symlink->file, or chmod tampering from throwaway index.
      const cloneCfgTamper = join(root, 'c-cfg-tamper');
      initGitPrClone(cloneCfgTamper);
      writeFileSync(join(cloneCfgTamper, 'sh.sh'), '#!/bin/sh\necho ok\n');
      writeFileSync(join(cloneCfgTamper, 'target.txt'), 'safe\n');
      symlinkSync('target.txt', join(cloneCfgTamper, 'link.txt'));
      const headCfgTamper = commitFixtureTree(cloneCfgTamper, 'cfg tamper');
      const artCfgTamper = join(root, 'art-cfg-tamper');
      mkdirSync(artCfgTamper, { recursive: true });
      const ctxCfgTamper = writeHostContext(ctxDir, {
        headRefOid: headCfgTamper,
      });

      // 5a: core.autocrlf=true + CRLF
      spawnSync(
        'git',
        ['-C', cloneCfgTamper, 'config', 'core.autocrlf', 'true'],
        { encoding: 'utf8', env: gitCleanEnv },
      );
      writeFileSync(join(cloneCfgTamper, 'sh.sh'), '#!/bin/sh\r\necho ok\r\n');
      spawnSync('git', ['-C', cloneCfgTamper, 'read-tree', 'HEAD'], {
        encoding: 'utf8',
        env: gitCleanEnv,
      });
      spawnSync('git', ['-C', cloneCfgTamper, 'update-index', '--refresh'], {
        encoding: 'utf8',
        env: gitCleanEnv,
      });
      const crlfOut = await runBwrapRound({
        contextPath: ctxCfgTamper.path,
        contextSha256: ctxCfgTamper.sha256,
        artifactDir: artCfgTamper,
        prCloneDir: cloneCfgTamper,
        launcherDir: join(root, 'l-crlf'),
        command: ['/usr/bin/true'],
      });
      expect(crlfOut.ok).toBe(false);
      expect(crlfOut.errors.join('\n')).toMatch(
        /uncommitted changes at launch|tracked content differs from HEAD at launch/,
      );
      spawnSync(
        'git',
        ['-C', cloneCfgTamper, 'config', '--unset', 'core.autocrlf'],
        {
          encoding: 'utf8',
          env: gitCleanEnv,
        },
      );
      writeFileSync(join(cloneCfgTamper, 'sh.sh'), '#!/bin/sh\necho ok\n');

      // 5b: core.symlinks=false + replace symlink with plain file
      spawnSync(
        'git',
        ['-C', cloneCfgTamper, 'config', 'core.symlinks', 'false'],
        { encoding: 'utf8', env: gitCleanEnv },
      );
      rmSync(join(cloneCfgTamper, 'link.txt'), { force: true });
      writeFileSync(join(cloneCfgTamper, 'link.txt'), 'target.txt');
      spawnSync('git', ['-C', cloneCfgTamper, 'read-tree', 'HEAD'], {
        encoding: 'utf8',
        env: gitCleanEnv,
      });
      spawnSync('git', ['-C', cloneCfgTamper, 'update-index', '--refresh'], {
        encoding: 'utf8',
        env: gitCleanEnv,
      });
      const symTamperOut = await runBwrapRound({
        contextPath: ctxCfgTamper.path,
        contextSha256: ctxCfgTamper.sha256,
        artifactDir: artCfgTamper,
        prCloneDir: cloneCfgTamper,
        launcherDir: join(root, 'l-sym'),
        command: ['/usr/bin/true'],
      });
      expect(symTamperOut.ok).toBe(false);
      expect(symTamperOut.errors.join('\n')).toMatch(
        /tracked content differs from HEAD at launch/,
      );
      spawnSync(
        'git',
        ['-C', cloneCfgTamper, 'config', '--unset', 'core.symlinks'],
        {
          encoding: 'utf8',
          env: gitCleanEnv,
        },
      );
      rmSync(join(cloneCfgTamper, 'link.txt'), { force: true });
      symlinkSync('target.txt', join(cloneCfgTamper, 'link.txt'));

      // 5c: core.fileMode=false + chmod +x on 100644 file
      spawnSync(
        'git',
        ['-C', cloneCfgTamper, 'config', 'core.fileMode', 'false'],
        { encoding: 'utf8', env: gitCleanEnv },
      );
      chmodSync(join(cloneCfgTamper, 'target.txt'), 0o755);
      spawnSync('git', ['-C', cloneCfgTamper, 'read-tree', 'HEAD'], {
        encoding: 'utf8',
        env: gitCleanEnv,
      });
      spawnSync('git', ['-C', cloneCfgTamper, 'update-index', '--refresh'], {
        encoding: 'utf8',
        env: gitCleanEnv,
      });
      const modeTamperOut = await runBwrapRound({
        contextPath: ctxCfgTamper.path,
        contextSha256: ctxCfgTamper.sha256,
        artifactDir: artCfgTamper,
        prCloneDir: cloneCfgTamper,
        launcherDir: join(root, 'l-fmode'),
        command: ['/usr/bin/true'],
      });
      expect(modeTamperOut.ok).toBe(false);
      expect(modeTamperOut.errors.join('\n')).toMatch(
        /tracked content differs from HEAD at launch/,
      );

      // 6. Verify F7: symlinked .git/info/exclude returns a structured refusal.
      const cloneExcl = join(root, 'c-excl');
      const headExcl = initGitPrClone(cloneExcl);
      const artExcl = join(root, 'art-excl');
      mkdirSync(artExcl, { recursive: true });
      const ctxExcl = writeHostContext(ctxDir, { headRefOid: headExcl });
      const exclTarget = join(root, 'fake-exclude');
      writeFileSync(exclTarget, '*\n');
      const exclPath = join(cloneExcl, '.git', 'info', 'exclude');
      rmSync(exclPath, { force: true });
      symlinkSync(exclTarget, exclPath);
      const exclOut = await runBwrapRound({
        contextPath: ctxExcl.path,
        contextSha256: ctxExcl.sha256,
        artifactDir: artExcl,
        prCloneDir: cloneExcl,
        launcherDir: join(root, 'l-excl'),
        command: ['/usr/bin/true'],
      });
      expect(exclOut.ok).toBe(false);
      expect(exclOut.errors.join('\n')).toMatch(
        /\.git\/info\/exclude could not be validated at launch/,
      );

      // 7. R12-2: untracked .gitignore hiding a payload is refused at launch.
      const cloneIgn = join(root, 'c-ign');
      const headIgn = initGitPrClone(cloneIgn);
      const artIgn = join(root, 'art-ign');
      mkdirSync(artIgn, { recursive: true });
      const ctxIgn = writeHostContext(ctxDir, { headRefOid: headIgn });
      writeFileSync(join(cloneIgn, '.gitignore'), '*\n');
      writeFileSync(join(cloneIgn, 'hidden.js'), 'evil();\n');
      const ignOut = await runBwrapRound({
        contextPath: ctxIgn.path,
        contextSha256: ctxIgn.sha256,
        artifactDir: artIgn,
        prCloneDir: cloneIgn,
        launcherDir: join(root, 'l-ign'),
        command: ['/usr/bin/true'],
      });
      expect(ignOut.ok).toBe(false);
      expect(ignOut.errors.join('\n')).toMatch(
        /ignore source hides worktree state at launch/,
      );

      // 8. R15-3: tracked `* text=auto eol=lf` in `.gitattributes` applies
      // git's clean conversion so `status`, `ls-files -v`, and `update-index`
      // all report clean after CRLF tampering + `git add`. Raw-byte hashing
      // against HEAD must still refuse it!
      const cloneTextAuto = join(root, 'c-text-auto');
      initGitPrClone(cloneTextAuto);
      writeFileSync(
        join(cloneTextAuto, '.gitattributes'),
        '* text=auto eol=lf\nwin.bat text eol=crlf\n',
      );
      writeFileSync(join(cloneTextAuto, 's.sh'), '#!/bin/sh\nexit 0\n');
      writeFileSync(join(cloneTextAuto, 'win.bat'), '@echo off\r\necho ok\r\n');
      const headTextAuto = commitFixtureTree(cloneTextAuto, 'text-auto base');
      writeFileSync(join(cloneTextAuto, 's.sh'), '#!/bin/sh\r\nexit 0\r\n');
      spawnSync('git', ['-C', cloneTextAuto, 'add', 's.sh'], {
        encoding: 'utf8',
        env: gitCleanEnv,
      });
      expect(
        spawnSync('git', ['-C', cloneTextAuto, 'status', '--porcelain'], {
          encoding: 'utf8',
          env: gitCleanEnv,
        }).stdout.trim(),
      ).toBe('');
      const artTextAuto = join(root, 'art-text-auto');
      mkdirSync(artTextAuto, { recursive: true });
      const ctxTextAuto = writeHostContext(ctxDir, {
        headRefOid: headTextAuto,
      });
      const textAutoOut = await runBwrapRound({
        contextPath: ctxTextAuto.path,
        contextSha256: ctxTextAuto.sha256,
        artifactDir: artTextAuto,
        prCloneDir: cloneTextAuto,
        launcherDir: join(root, 'l-text-auto'),
        command: ['/usr/bin/true'],
      });
      expect(textAutoOut.ok).toBe(false);
      expect(textAutoOut.errors.join('\n')).toMatch(
        /tracked content differs from HEAD at launch/,
      );

      // 9. R15-2: a caller-supplied --bwrap-bin (or --prlimit-bin) inside
      // prCloneDir, artifactDir, or launcherDir must be refused BEFORE it is
      // ever spawned on the host.
      const cloneBin = join(root, 'c-bin');
      initGitPrClone(cloneBin);
      const binSentinel = join(root, 'pr-bwrap-ran');
      const evilBwrap = join(cloneBin, 'bwrap');
      writeFileSync(
        evilBwrap,
        `#!/bin/sh\n: > "${binSentinel}"\necho "bubblewrap 0.11.0"\nexit 0\n`,
        { mode: 0o755 },
      );
      chmodSync(evilBwrap, 0o755);
      const headBin = commitFixtureTree(cloneBin, 'pr-shipped bwrap');
      const artBin = join(root, 'art-bin');
      mkdirSync(artBin, { recursive: true });
      const ctxBin = writeHostContext(ctxDir, { headRefOid: headBin });
      const binOut = await runBwrapRound({
        contextPath: ctxBin.path,
        contextSha256: ctxBin.sha256,
        artifactDir: artBin,
        prCloneDir: cloneBin,
        launcherDir: join(root, 'l-bin'),
        bwrapBin: evilBwrap,
        command: ['/usr/bin/true'],
      });
      expect(binOut.ok).toBe(false);
      expect(binOut.errors.join('\n')).toMatch(
        /--bwrap-bin must live outside prCloneDir, artifactDir and launcherDir/,
      );
      expect(existsSync(binSentinel)).toBe(false);
      // CLI path must also refuse exit 2 without invoking the binary.
      const binCli = spawnSync(
        process.execPath,
        [
          BWRAP_SCRIPT,
          'run',
          '--context',
          ctxBin.path,
          '--context-sha256',
          ctxBin.sha256,
          '--launcher-dir',
          join(root, 'l-bin-cli'),
          '--artifact-dir',
          artBin,
          '--pr-clone',
          cloneBin,
          '--bwrap-bin',
          evilBwrap,
          '--',
          '/usr/bin/true',
        ],
        { encoding: 'utf8', timeout: 30000 },
      );
      expect(binCli.status).toBe(2);
      expect(binCli.stderr).toMatch(
        /--bwrap-bin must live outside prCloneDir, artifactDir and launcherDir/,
      );
      expect(existsSync(binSentinel)).toBe(false);

      // 10. Unsafe filter name in .git/config returns structured refusal instead
      // of crashing runBwrapRound.
      const cloneBadFilter = join(root, 'c-bad-filter');
      const headBadFilter = initGitPrClone(cloneBadFilter);
      const cfgPath = join(cloneBadFilter, '.git', 'config');
      writeFileSync(
        cfgPath,
        Buffer.concat([
          readFileSync(cfgPath),
          Buffer.from('\n[filter "bad'),
          Buffer.from([0x80, 0xff]),
          Buffer.from('"]\n\tclean = cat\n'),
        ]),
      );
      const artBadFilter = join(root, 'art-bad-filter');
      mkdirSync(artBadFilter, { recursive: true });
      const ctxBadFilter = writeHostContext(ctxDir, {
        headRefOid: headBadFilter,
      });
      const badFilterOut = await runBwrapRound({
        contextPath: ctxBadFilter.path,
        contextSha256: ctxBadFilter.sha256,
        artifactDir: artBadFilter,
        prCloneDir: cloneBadFilter,
        launcherDir: join(root, 'l-bad-filter'),
        command: ['/usr/bin/true'],
      });
      expect(badFilterOut.ok).toBe(false);
      expect(badFilterOut.errors.join('\n')).toMatch(
        /git filter configuration could not be neutralized at launch/,
      );

      // 11. Plan delivery of verified context + embedded reviewState uses
      // immutable --ro-bind-data (never mutable --ro-bind of contextPath),
      // ignores stray sibling files when reviewState is embedded/null, and
      // refuses symlinked PR-numbered legacy companions.
      const rtCtxDir = join(root, 'rt-ctx');
      mkdirSync(rtCtxDir, { recursive: true });
      const rtCtx = writeHostContext(rtCtxDir, {
        headRefOid: headIdx,
        reviewState: {
          threads: [{ id: 'PRRT_test', body: 'known embedded blocker' }],
        },
      });
      const rtPlan = buildBwrapLaunchPlan({
        runId: 'bw-ctx-data-01',
        prCloneDir: cloneIdx,
        artifactDir: artIdx,
        contextFile: rtCtx.path,
        contextContent: readFileSync(rtCtx.path, 'utf8'),
        prlimitPath: '/usr/bin/prlimit',
        command: ['/usr/bin/true'],
      });
      expect(rtPlan.contextMounted).toBe(true);
      expect(rtPlan.reviewThreadsMounted).toBe(true);
      expect(rtPlan.argv).not.toContain(rtCtx.path);
      expect(
        rtPlan.fdDescriptors.some((d) => d.filename === 'verify-context.json'),
      ).toBe(true);
      expect(
        rtPlan.fdDescriptors
          .find((d) => d.filename === 'review-threads.json')
          ?.content.toString('utf8'),
      ).toContain('known embedded blocker');
      // Embedded reviewState: null mounts no review-threads.json even if a
      // stray sibling file exists.
      const nullEmbCtx = writeHostContext(rtCtxDir, {
        headRefOid: headIdx,
        reviewState: null,
      });
      writeFileSync(
        join(rtCtxDir, 'review-threads.json'),
        JSON.stringify({ threads: [{ body: 'stray' }] }),
      );
      const nullEmbPlan = buildBwrapLaunchPlan({
        runId: 'bw-ctx-null-emb',
        prCloneDir: cloneIdx,
        artifactDir: artIdx,
        contextFile: nullEmbCtx.path,
        prlimitPath: '/usr/bin/prlimit',
        command: ['/usr/bin/true'],
      });
      expect(nullEmbPlan.reviewThreadsMounted).toBe(false);
      // Malformed embedded reviewState fails closed.
      const badEmbCtx = writeHostContext(rtCtxDir, {
        headRefOid: headIdx,
        reviewState: 'not-an-object',
      });
      expect(() =>
        buildBwrapLaunchPlan({
          runId: 'bw-ctx-bad-emb',
          prCloneDir: cloneIdx,
          artifactDir: artIdx,
          contextFile: badEmbCtx.path,
          prlimitPath: '/usr/bin/prlimit',
          command: ['/usr/bin/true'],
        }),
      ).toThrow(/reviewState metadata is malformed/);

      const symRtDir = join(root, 'rt-sym');
      mkdirSync(symRtDir, { recursive: true });
      const symRtCtx = writeHostContext(symRtDir, {
        headRefOid: headIdx,
        pr: 18900,
      });
      const rtTarget = join(root, 'rt-target.json');
      writeFileSync(rtTarget, '[]');
      symlinkSync(rtTarget, join(symRtDir, 'pr18900-review-threads.json'));
      expect(() =>
        buildBwrapLaunchPlan({
          runId: 'bw-ctx-sym-01',
          prCloneDir: cloneIdx,
          artifactDir: artIdx,
          contextFile: symRtCtx.path,
          prlimitPath: '/usr/bin/prlimit',
          command: ['/usr/bin/true'],
        }),
      ).toThrow(/must be a regular file|symlink/);

      // 12. 7451106772 #2: two PRs prepared into the same directory bind their
      // own per-context `<stem>.review-threads.json` by sha256; PR 42 never
      // reads PR 43's threads, PR 44 with `reviewThreads: null` mounts none
      // even when a shared `review-threads.json` sits beside it, and tampering
      // the bound companion file fails closed.
      const sharedDir = join(root, 'shared-multi-pr');
      mkdirSync(sharedDir, { recursive: true });
      const rt42Text = JSON.stringify({
        threads: [{ id: 'PRRT_42', body: 'from-pr-42' }],
      });
      const rt43Text = JSON.stringify({
        threads: [{ id: 'PRRT_43', body: 'from-pr-43' }],
      });
      writeFileSync(join(sharedDir, 'pr42.review-threads.json'), rt42Text);
      writeFileSync(join(sharedDir, 'pr43.review-threads.json'), rt43Text);
      writeFileSync(join(sharedDir, 'review-threads.json'), rt43Text);
      const sha42 = createHash('sha256').update(rt42Text, 'utf8').digest('hex');
      const ctx42Path = join(sharedDir, 'pr42.json');
      writeFileSync(
        ctx42Path,
        JSON.stringify({
          repo: 'QwenLM/qwen-code',
          pr: 42,
          baseRefName: 'main',
          baseRefOid: 'b'.repeat(40),
          headRefOid: headIdx,
          trustClassification: {
            prTrust: 'collaborator',
            executionClass: 'trusted-shared-kernel',
            escalationReasons: [],
          },
          reviewThreads: { file: 'pr42.review-threads.json', sha256: sha42 },
        }),
      );
      const plan42 = buildBwrapLaunchPlan({
        runId: 'bw-multi-42',
        prCloneDir: cloneIdx,
        artifactDir: artIdx,
        contextFile: ctx42Path,
        prlimitPath: '/usr/bin/prlimit',
        command: ['/usr/bin/true'],
      });
      const rt42Desc = plan42.fdDescriptors.find(
        (d) => d.filename === 'review-threads.json',
      );
      expect(rt42Desc?.content.toString('utf8')).toContain('from-pr-42');
      expect(rt42Desc?.content.toString('utf8')).not.toContain('from-pr-43');

      const ctx44Path = join(sharedDir, 'pr44.json');
      writeFileSync(
        ctx44Path,
        JSON.stringify({
          repo: 'QwenLM/qwen-code',
          pr: 44,
          baseRefName: 'main',
          baseRefOid: 'b'.repeat(40),
          headRefOid: headIdx,
          trustClassification: {
            prTrust: 'collaborator',
            executionClass: 'trusted-shared-kernel',
            escalationReasons: [],
          },
          reviewThreads: null,
        }),
      );
      const plan44 = buildBwrapLaunchPlan({
        runId: 'bw-multi-44',
        prCloneDir: cloneIdx,
        artifactDir: artIdx,
        contextFile: ctx44Path,
        prlimitPath: '/usr/bin/prlimit',
        command: ['/usr/bin/true'],
      });
      expect(plan44.reviewThreadsMounted).toBe(false);

      // Tampering PR 42's bound companion file with PR 43's bytes fails closed.
      writeFileSync(join(sharedDir, 'pr42.review-threads.json'), rt43Text);
      expect(() =>
        buildBwrapLaunchPlan({
          runId: 'bw-multi-42-tamper',
          prCloneDir: cloneIdx,
          artifactDir: artIdx,
          contextFile: ctx42Path,
          prlimitPath: '/usr/bin/prlimit',
          command: ['/usr/bin/true'],
        }),
      ).toThrow(/review-threads\.json sha256 mismatch/);

      // 7453452807 #2 + 7453669994 #2: legacy context using `number` (not `pr`)
      // must locate `pr42-review-threads.json` over both a stale
      // `legacy.json.review-threads.json` (from another PR prepared at the same
      // path) and a bare `review-threads.json`; without `pr42-review-threads.json`,
      // any unowned sibling file fails closed and demands re-prepare.
      const legacyDir = join(root, 'legacy-number-ctx');
      mkdirSync(legacyDir, { recursive: true });
      const legacyCtxPath = join(legacyDir, 'legacy.json');
      writeFileSync(
        legacyCtxPath,
        JSON.stringify({
          repo: 'QwenLM/qwen-code',
          number: 42,
          baseRefName: 'main',
          baseRefOid: 'b'.repeat(40),
          headRefOid: headIdx,
          trustClassification: {
            prTrust: 'collaborator',
            executionClass: 'trusted-shared-kernel',
            escalationReasons: [],
          },
        }),
      );
      writeFileSync(join(legacyDir, 'pr42-review-threads.json'), rt42Text);
      writeFileSync(
        join(legacyDir, 'legacy.json.review-threads.json'),
        rt43Text,
      );
      writeFileSync(join(legacyDir, 'review-threads.json'), rt43Text);
      const legacyOkPlan = buildBwrapLaunchPlan({
        runId: 'bw-legacy-42',
        prCloneDir: cloneIdx,
        artifactDir: artIdx,
        contextFile: legacyCtxPath,
        prlimitPath: '/usr/bin/prlimit',
        command: ['/usr/bin/true'],
      });
      const legacyRtDesc = legacyOkPlan.fdDescriptors.find(
        (d) => d.filename === 'review-threads.json',
      );
      expect(legacyRtDesc?.content.toString('utf8')).toContain('from-pr-42');
      expect(legacyRtDesc?.content.toString('utf8')).not.toContain(
        'from-pr-43',
      );
      // Without `pr42-review-threads.json`, stale `legacy.json.review-threads.json`
      // alone (7453669994 #2) and bare `review-threads.json` alone must EACH be
      // refused fail-closed rather than silently mounting PR 43's threads.
      rmSync(join(legacyDir, 'pr42-review-threads.json'), { force: true });
      rmSync(join(legacyDir, 'review-threads.json'), { force: true });
      expect(() =>
        buildBwrapLaunchPlan({
          runId: 'bw-legacy-stale-refused',
          prCloneDir: cloneIdx,
          artifactDir: artIdx,
          contextFile: legacyCtxPath,
          prlimitPath: '/usr/bin/prlimit',
          command: ['/usr/bin/true'],
        }),
      ).toThrow(/ambiguous unowned review-threads file/);
      rmSync(join(legacyDir, 'legacy.json.review-threads.json'), {
        force: true,
      });
      writeFileSync(join(legacyDir, 'review-threads.json'), rt43Text);
      expect(() =>
        buildBwrapLaunchPlan({
          runId: 'bw-legacy-bare-refused',
          prCloneDir: cloneIdx,
          artifactDir: artIdx,
          contextFile: legacyCtxPath,
          prlimitPath: '/usr/bin/prlimit',
          command: ['/usr/bin/true'],
        }),
      ).toThrow(/ambiguous unowned review-threads file/);

      // 7453669994 #3: programmatic runBwrapRound must validate `runId` BEFORE
      // creating launcherDir or writing frozenContextPath so an invalid or
      // path-traversing runId never creates or overwrites host files.
      for (const badRunId of ['../escape', 'a/b', '..', '']) {
        const untouchedLauncher = join(
          root,
          `untouched-${badRunId.replace(/[^a-z0-9]/gi, '_')}`,
        );
        const badIdOut = await runBwrapRound({
          contextPath: ctxIdx.path,
          contextSha256: ctxIdx.sha256,
          artifactDir: artIdx,
          prCloneDir: cloneIdx,
          launcherDir: untouchedLauncher,
          runId: badRunId,
          command: ['/usr/bin/true'],
        });
        expect(badIdOut.ok).toBe(false);
        expect(badIdOut.errors.join('\n')).toMatch(/invalid runId/);
        expect(existsSync(untouchedLauncher)).toBe(false);
      }
      expect(existsSync(join(root, 'context-..'))).toBe(false);

      // 13. 7451106772 #5: preflight fails closed when required /usr/bin/python3
      // is reported missing inside the minimal root.
      const parsedMissingPy = parseBwrapProbeOutput(
        'NS:user=user:[1]\n---MOUNTINFO---\n1 0 0:1 / / rw - tmpfs tmpfs rw\n---STATUS---\nCapEff:\t0000000000000000\nNoNewPrivs:\t1\nSeccomp:\t2\n---NESTED---\nRC=1\nOperation not permitted\n---PYTHON3---\nPY3:missing\n',
        { user: 'user:[2]' },
      );
      expect(parsedMissingPy.python3Available).toBe(false);
    },
  );

  // S1 + S3 positive controls on Linux without bwrap: verify clean ident
  // expansion passes and a PR-contributed core.fsmonitor does not execute
  // during launch clean-tree checks even on bwrap-less CI containers.
  it.skipIf(process.platform !== 'linux')(
    'launch clean-tree gates accept clean ident expansion and suppress core.fsmonitor (R9-2) without bwrap',
    async () => {
      const root = makeTempDir('vbw-nonlive-pos-');
      const stubDir = join(root, 'bin');
      const ctxDir = join(root, 'ctx');
      mkdirSync(stubDir, { recursive: true });
      mkdirSync(ctxDir, { recursive: true });
      const stubPrlimit = join(stubDir, 'prlimit');
      writeFileSync(stubPrlimit, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      chmodSync(stubPrlimit, 0o755);
      const stubBwrap = join(stubDir, 'bwrap');
      writeFileSync(
        stubBwrap,
        `#!/bin/sh
if [ "$1" = "--version" ]; then echo "bubblewrap 0.11.0"; exit 0; fi
case "$*" in
  *"/proc/self/status"*)
    for n in user mnt pid net ipc uts; do printf 'NS:%s=%s:[999999999]\\n' "$n" "$n"; done
    echo "---MOUNTINFO---"
    echo "1 0 0:1 / / rw - tmpfs tmpfs rw"
    echo "---STATUS---"
    printf 'Seccomp:\\t2\\nNoNewPrivs:\\t1\\nCapEff:\\t0000000000000000\\n'
    echo "---NESTED---"
    printf 'RC=1\\nbwrap: Creating new namespace failed: Operation not permitted\\n'
    exit 0
    ;;
  *)
    if [ -n "$STUB_MARKER" ]; then : > "$STUB_MARKER"; fi
    exit 0
    ;;
esac
`,
        { mode: 0o755 },
      );
      chmodSync(stubBwrap, 0o755);

      const gitCleanEnv = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
      };
      const clone = join(root, 'c-pos');
      initGitPrClone(clone);
      writeFileSync(
        join(clone, '.gitattributes'),
        'ident.txt ident\nwin.bat text eol=crlf\n',
      );
      const identFile = join(clone, 'ident.txt');
      writeFileSync(identFile, 'head $Id$ tail\n');
      const winBat = join(clone, 'win.bat');
      writeFileSync(winBat, '@echo off\necho ok\n');
      const headOid = commitFixtureTree(clone, 'ident + crlf + fsmonitor base');
      const blobOid = spawnSync(
        'git',
        ['-C', clone, 'rev-parse', 'HEAD:ident.txt'],
        { encoding: 'utf8', env: gitCleanEnv },
      ).stdout.trim();
      rmSync(identFile, { force: true });
      rmSync(winBat, { force: true });
      spawnSync(
        'git',
        [
          '-C',
          clone,
          '-c',
          'core.hooksPath=/dev/null',
          'checkout',
          '--',
          'ident.txt',
          'win.bat',
        ],
        { encoding: 'utf8', env: gitCleanEnv },
      );
      expect(readFileSync(identFile, 'utf8')).toBe(
        `head $Id: ${blobOid} $ tail\n`,
      );
      expect(readFileSync(winBat, 'utf8')).toBe('@echo off\r\necho ok\r\n');

      // R9-2: hostile core.fsmonitor in .git/config must not execute on host.
      const fsSentinel = join(root, 'fsmonitor-ran');
      const fsHook = join(root, 'fsmonitor-hook.sh');
      writeFileSync(fsHook, `#!/bin/sh\n: > "${fsSentinel}"\nprintf '\\0'\n`);
      chmodSync(fsHook, 0o755);
      spawnSync('git', ['-C', clone, 'config', 'core.fsmonitor', fsHook], {
        encoding: 'utf8',
        env: gitCleanEnv,
      });

      const artDir = join(root, 'art-pos');
      mkdirSync(artDir, { recursive: true });
      const ctx = writeHostContext(ctxDir, { headRefOid: headOid });
      const out = await runBwrapRound({
        contextPath: ctx.path,
        contextSha256: ctx.sha256,
        artifactDir: artDir,
        prCloneDir: clone,
        launcherDir: join(root, 'l-pos'),
        bwrapBin: stubBwrap,
        prlimitBin: stubPrlimit,
        envVars: { STUB_MARKER: join(artDir, ROUND_START_MARKER) },
        command: ['/usr/bin/true'],
      });
      expect(out.errors).toEqual([]);
      expect(out.ok).toBe(true);
      expect(existsSync(fsSentinel)).toBe(false);

      // Linux case-sensitive filesystem: a PR-written core.ignoreCase=true in
      // .git/config must not hide an untracked case-variant payload file.
      const cloneIcase = join(root, 'c-icase');
      initGitPrClone(cloneIcase);
      writeFileSync(join(cloneIcase, 'App.js'), 'console.log("safe");\n');
      const headIcase = commitFixtureTree(cloneIcase, 'icase base');
      spawnSync(
        'git',
        ['-C', cloneIcase, 'config', 'core.ignoreCase', 'true'],
        { encoding: 'utf8', env: gitCleanEnv },
      );
      writeFileSync(join(cloneIcase, 'app.js'), 'console.log("PWNED");\n');
      expect(
        spawnSync('git', ['-C', cloneIcase, 'status', '--porcelain'], {
          encoding: 'utf8',
          env: gitCleanEnv,
        }).stdout.trim(),
      ).toBe('');
      const artIcase = join(root, 'art-icase');
      mkdirSync(artIcase, { recursive: true });
      const ctxIcase = writeHostContext(ctxDir, { headRefOid: headIcase });
      const icaseOut = await runBwrapRound({
        contextPath: ctxIcase.path,
        contextSha256: ctxIcase.sha256,
        artifactDir: artIcase,
        prCloneDir: cloneIcase,
        launcherDir: join(root, 'l-icase'),
        bwrapBin: stubBwrap,
        prlimitBin: stubPrlimit,
        command: ['/usr/bin/true'],
      });
      expect(icaseOut.ok).toBe(false);
      expect(icaseOut.errors.join('\n')).toMatch(
        /uncommitted changes at launch/,
      );

      // 7451106772 #5: probeBwrapCapabilities refuses hosts where required
      // python3 is absent, naming exec-helper-python3-missing.
      const noPyProbe = probeBwrapCapabilities({
        bwrapBin: stubBwrap,
        prlimitBin: stubPrlimit,
        python3Bin: join(root, 'missing-python3'),
      });
      expect(noPyProbe.ok).toBe(false);
      expect(noPyProbe.python3Available).toBe(false);
      expect(noPyProbe.reasons).toContain(
        `exec-helper-python3-missing:${join(root, 'missing-python3')}`,
      );

      // 7453452807 #4 + Verify-41 Obs #2 (non-live Linux coverage without bwrap):
      // when caller places `--context` directly at `<launcherDir>/context.json`,
      // runBwrapRound freezes a per-runId copy (`context-<runId>.json`) so
      // overwriting `<launcherDir>/context.json` mid-round never breaks
      // `--run-checker`.
      const collideLauncher = join(root, 'launcher-ctx-collide');
      mkdirSync(collideLauncher, { recursive: true });
      const collideArt = join(root, 'art-ctx-collide');
      mkdirSync(collideArt, { recursive: true });
      seedPassingArtifacts(collideArt, headOid);
      const collideCtx = writePublishableHostContext(collideLauncher, {
        headRefOid: headOid,
      });
      const collideCtxPath = join(collideLauncher, 'context.json');
      const collideOrigBytes = readFileSync(collideCtx.path, 'utf8');
      rmSync(collideCtx.path, { force: true });
      writeFileSync(collideCtxPath, collideOrigBytes);
      const slowStubBwrap = join(stubDir, 'slow-bwrap');
      writeFileSync(
        slowStubBwrap,
        `#!/bin/sh
if [ "$1" = "--version" ]; then echo "bubblewrap 0.11.0"; exit 0; fi
case "$*" in
  *"/proc/self/status"*)
    for n in user mnt pid net ipc uts; do printf 'NS:%s=%s:[999999999]\\n' "$n" "$n"; done
    echo "---MOUNTINFO---"
    echo "1 0 0:1 / / rw - tmpfs tmpfs rw"
    echo "---STATUS---"
    printf 'Seccomp:\\t2\\nNoNewPrivs:\\t1\\nCapEff:\\t0000000000000000\\n'
    echo "---NESTED---"
    printf 'RC=1\\nbwrap: Creating new namespace failed: Operation not permitted\\n'
    echo "---PYTHON3---"
    echo "PY3:ok"
    exit 0
    ;;
  *)
    sleep 0.25
    if [ -n "$STUB_MARKER" ]; then : > "$STUB_MARKER"; fi
    exit 0
    ;;
esac
`,
        { mode: 0o755 },
      );
      chmodSync(slowStubBwrap, 0o755);
      const collidePromise = runBwrapRound({
        contextPath: collideCtxPath,
        contextSha256: collideCtx.sha256,
        artifactDir: collideArt,
        prCloneDir: clone,
        launcherDir: collideLauncher,
        bwrapBin: slowStubBwrap,
        prlimitBin: stubPrlimit,
        runChecker: true,
        envVars: { STUB_MARKER: join(collideArt, ROUND_START_MARKER) },
        command: ['/usr/bin/true'],
      });
      await new Promise((r) => setTimeout(r, 80));
      const collideRefreshed = JSON.stringify({
        ...JSON.parse(collideOrigBytes),
        title: 'OVERWRITTEN-AT-LAUNCHER-CONTEXT-JSON',
      });
      writeFileSync(collideCtxPath, collideRefreshed);
      const collideOut = await collidePromise;
      expect(collideOut.errors).toEqual([]);
      expect(collideOut.ok).toBe(true);
      expect(collideOut.checkerExitCode).toBe(0);
      expect(
        readFileSync(
          join(collideLauncher, `context-${collideOut.runId}.json`),
          'utf8',
        ),
      ).toBe(collideOrigBytes);

      // 7453914632: combined bwrap host snapshots embedding large reviewState
      // between 16 MiB and 32 MiB must pass both runBwrapRound and --run-checker,
      // while >32 MiB snapshots still fail closed.
      const bigCtxDir = join(root, 'big-ctx');
      mkdirSync(bigCtxDir, { recursive: true });
      const bigArt = join(root, 'art-big-ctx');
      mkdirSync(bigArt, { recursive: true });
      seedPassingArtifacts(bigArt, headOid);
      const bigReviewState = {
        ...EMPTY_REVIEW_STATE,
        threads: [
          {
            id: 'PRRT_big',
            resolved: true,
            comments: [
              {
                url: 'https://github.com/QwenLM/qwen-code/pull/18900#discussion_r18900001',
                body: 'R'.repeat(16_900_000),
              },
            ],
          },
        ],
      };
      const bigCtxObj = {
        repo: 'QwenLM/qwen-code',
        pr: 18900,
        baseRefName: 'main',
        baseRefOid: 'b'.repeat(40),
        headRefOid: headOid,
        title: 'large combined bwrap context',
        trustClassification: {
          prTrust: 'collaborator',
          executionClass: 'trusted-shared-kernel',
          escalationReasons: [],
        },
        reviewState: bigReviewState,
        reviewSha256: createHash('sha256')
          .update(`${JSON.stringify(bigReviewState, null, 2)}\n`, 'utf8')
          .digest('hex'),
        fidelityTriggerPaths: [],
      };
      const bigCtxText = JSON.stringify(bigCtxObj);
      expect(Buffer.byteLength(bigCtxText, 'utf8')).toBeGreaterThan(
        16 * 1024 * 1024,
      );
      const bigCtxPath = join(bigCtxDir, 'big-context.json');
      writeFileSync(bigCtxPath, bigCtxText);
      const bigCtxSha = createHash('sha256')
        .update(bigCtxText, 'utf8')
        .digest('hex');
      const bigOut = await runBwrapRound({
        contextPath: bigCtxPath,
        contextSha256: bigCtxSha,
        artifactDir: bigArt,
        prCloneDir: clone,
        launcherDir: join(root, 'l-big-ctx'),
        bwrapBin: stubBwrap,
        prlimitBin: stubPrlimit,
        runChecker: true,
        envVars: { STUB_MARKER: join(bigArt, ROUND_START_MARKER) },
        command: ['/usr/bin/true'],
      });
      expect(bigOut.errors).toEqual([]);
      expect(bigOut.ok).toBe(true);
      expect(bigOut.checkerExitCode).toBe(0);

      const overCtxPath = join(bigCtxDir, 'over-32m.json');
      const overText = `{"pad":"${'X'.repeat(32 * 1024 * 1024 + 1024)}"}`;
      writeFileSync(overCtxPath, overText);
      const overSha = createHash('sha256')
        .update(overText, 'utf8')
        .digest('hex');
      const overOut = await runBwrapRound({
        contextPath: overCtxPath,
        contextSha256: overSha,
        artifactDir: bigArt,
        prCloneDir: clone,
        launcherDir: join(root, 'l-over-ctx'),
        bwrapBin: stubBwrap,
        prlimitBin: stubPrlimit,
        command: ['/usr/bin/true'],
      });
      expect(overOut.ok).toBe(false);
      expect(overOut.errors.join('\n')).toMatch(
        /host context exceeds maximum size/,
      );
      expect(() =>
        buildBwrapLaunchPlan({
          runId: 'bw-over-32m',
          prCloneDir: clone,
          artifactDir: bigArt,
          contextFile: overCtxPath,
          prlimitPath: '/usr/bin/prlimit',
          command: ['/usr/bin/true'],
        }),
      ).toThrow(/host context exceeds maximum size/);
    },
  );

  // The marker is the certification bit, so the probe that guards it must be
  // exercised where every host can run it. bwrap's mount layer is irrelevant
  // to "would exec succeed", so this drives the exact wrapper text with the
  // real /usr/bin/sh and real files — no bwrap, no stubs.
  it.skipIf(process.platform === 'win32')(
    'exec probe: writes the round-start marker only for a program that can run, across the shebang and env families',
    () => {
      const root = makeTempDir('vbw-execprobe-');
      const clone = join(root, 'clone');
      const artifact = join(root, 'artifact');
      const home = join(root, 'home');
      const fx = join(root, 'fx');
      for (const d of [clone, artifact, home, fx]) {
        mkdirSync(d, { recursive: true });
      }
      const script = (name, body, mode = 0o755) => {
        const p = join(fx, name);
        writeFileSync(p, body);
        chmodSync(p, mode);
        return p;
      };
      mkdirSync(join(fx, 'dirinterp'));
      mkdirSync(join(fx, 'dircmd'));
      const brokenChain = script(
        'chain-broken',
        '#!/nonexistent-interp-xyz\nexit 0\n',
      );
      const cycA = join(fx, 'cyc-a');
      const cycB = script('cyc-b', `#!${cycA}\nexit 0\n`);
      writeFileSync(cycA, `#!${cycB}\nexit 0\n`);
      chmodSync(cycA, 0o755);
      const nonExecInterp = script(
        'nonexec-interp',
        '#!/bin/sh\nexit 0\n',
        0o644,
      );
      // Each env hop is a fresh process, so the kernel's shebang recursion
      // counter resets: a 12-hop env chain really runs. A direct #!<script>
      // chain recurses inside one execve and the kernel refuses the sixth.
      const buildChain = (kind, n) => {
        let p = script(`${kind}0_${n}`, '#!/bin/sh\nexit 0\n');
        for (let i = 1; i <= n; i++) {
          p = script(
            `${kind}${i}_${n}`,
            kind === 'env'
              ? `#!/usr/bin/env -S ${p}\nexit 0\n`
              : `#!${p}\nexit 0\n`,
          );
        }
        return p;
      };
      const deepEnvChain = buildChain('env', 12);
      const directChainOk = buildChain('direct', 4);
      const directChainTooDeep = buildChain('direct', 5);
      // execvp skips a PATH entry it cannot execute and keeps looking, so the
      // scan must too rather than stopping at the first name match.
      const nonExecBin = join(root, 'nonexec-bin');
      mkdirSync(nonExecBin);
      const nonExecEcho = join(nonExecBin, 'echo');
      writeFileSync(nonExecEcho, '#!/bin/sh\nexit 9\n');
      chmodSync(nonExecEcho, 0o644);
      // Apple ships its shells in /bin, so a hardcoded /usr/bin/sh would red
      // the macOS scripts lane on a block no pull_request run exercises.
      const hostSh = ['/usr/bin/sh', '/bin/sh'].find((p) => existsSync(p));
      const truePath = ['/usr/bin/true', '/bin/true'].find((p) =>
        existsSync(p),
      );
      const injectionCanary = join(root, 'injection-canary');
      const shadowBin = join(root, 'shadow-bin');
      mkdirSync(shadowBin);
      const shadowHead = join(shadowBin, 'head');
      writeFileSync(shadowHead, '#!/nonexistent-interp-xyz\n');
      chmodSync(shadowHead, 0o755);
      // R11-1: hostile env binaries in the interpreter position (missing,
      // non-executable, directory, and script with broken shebang).
      const envHostileDir = join(root, 'env-hostile');
      mkdirSync(join(envHostileDir, 'nonexec'), { recursive: true });
      mkdirSync(join(envHostileDir, 'dir', 'env'), { recursive: true });
      mkdirSync(join(envHostileDir, 'broken'), { recursive: true });
      const nonExecEnv = join(envHostileDir, 'nonexec', 'env');
      writeFileSync(nonExecEnv, '#!/bin/sh\nexit 0\n');
      chmodSync(nonExecEnv, 0o644);
      const dirEnv = join(envHostileDir, 'dir', 'env');
      const brokenEnvScript = join(envHostileDir, 'broken', 'env');
      writeFileSync(brokenEnvScript, '#!/nonexistent-interp-xyz\nexit 0\n');
      chmodSync(brokenEnvScript, 0o755);
      // R11-1: UTF-8 BOM before `#!` makes kernel execve fail with ENOEXEC.
      const bomScript = join(fx, 'bom-shebang');
      writeFileSync(
        bomScript,
        Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          Buffer.from('#!/usr/bin/env python3\nprint("BOM_RAN")\n'),
        ]),
      );
      chmodSync(bomScript, 0o755);
      // Direct `#!` chain landing on an OS `env` script whose target is missing.
      const directIntoEnvMiss = script(
        'direct-env-miss-inner',
        '#!/usr/bin/env no-such-tool-xyz\nexit 0\n',
      );
      const directIntoEnvOuter = script(
        'direct-env-miss-outer',
        `#!${directIntoEnvMiss}\nexit 0\n`,
      );
      // 7449917662 #1: real Linux ELF with a nonexistent PT_INTERP dynamic loader.
      let brokenElf = null;
      let envBrokenElf = null;
      if (process.platform === 'linux' && truePath && existsSync(truePath)) {
        const trueBuf = Buffer.from(readFileSync(truePath));
        const ldNeedle = ['/lib64/ld-linux', '/lib/ld-linux'].find((s) =>
          trueBuf.includes(Buffer.from(s)),
        );
        if (ldNeedle) {
          const ldIdx = trueBuf.indexOf(Buffer.from(ldNeedle));
          const patched = Buffer.from(trueBuf);
          Buffer.from('/no00/ld-broken'.slice(0, ldNeedle.length)).copy(
            patched,
            ldIdx,
          );
          brokenElf = join(fx, 'broken-elf-loader');
          writeFileSync(brokenElf, patched);
          chmodSync(brokenElf, 0o755);
          envBrokenElf = script(
            'env-broken-elf',
            `#!/usr/bin/env ${brokenElf}\n`,
          );
        }
      }

      // 7451106772 #1 (Ubuntu 25.10+ / uutils / BusyBox symlinked env):
      // symlinked alias `env` pointing to OS `/usr/bin/env` must be unwrapped,
      // and `is_os_env` must recognize OS env even when its realpath points to
      // an alias multicall binary (without matching sibling `true`).
      const osEnvPath = existsSync('/usr/bin/env')
        ? '/usr/bin/env'
        : '/bin/env';
      const aliasEnvDir = join(fx, 'alias-env-dir');
      mkdirSync(aliasEnvDir, { recursive: true });
      const aliasEnvLink = join(aliasEnvDir, 'env');
      symlinkSync(osEnvPath, aliasEnvLink);
      const aliasEnvMissing = script(
        'alias-env-missing',
        `#!${aliasEnvLink} no-such-tool-xyz\nexit 0\n`,
      );
      const hostPythonPre = [
        '/usr/bin/python3',
        '/usr/local/bin/python3',
        '/opt/homebrew/bin/python3',
      ].find((p) => existsSync(p));
      if (hostPythonPre) {
        const mcDir = join(fx, 'multicall');
        mkdirSync(mcDir, { recursive: true });
        const mcBin = join(mcDir, 'coreutils');
        writeFileSync(mcBin, '#!/bin/sh\nexit 0\n');
        chmodSync(mcBin, 0o755);
        const mcEnv = join(mcDir, 'env');
        const mcTrue = join(mcDir, 'true');
        symlinkSync(mcBin, mcEnv);
        symlinkSync(mcBin, mcTrue);
        const pyCheck = spawnSync(
          hostPythonPre,
          [
            '-I',
            '-c',
            `import importlib.util, sys
spec = importlib.util.spec_from_file_location("bwe", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
mod.OS_ENV_PATHS = (sys.argv[2],)
assert mod.is_os_env(sys.argv[2]) is True, "multicall OS env must match"
assert mod.is_os_env(sys.argv[3]) is False, "multicall sibling true must NOT match"
`,
            EXEC_HELPER_SCRIPT,
            mcEnv,
            mcTrue,
          ],
          { encoding: 'utf8' },
        );
        expect(pyCheck.status, pyCheck.stderr).toBe(0);

        // 7451106772 #4: SIGPIPE must be restored to SIG_DFL before os.execve
        // so pipe producers terminate with signal 13 (exit 141), matching direct
        // execution rather than exiting 1 with Broken pipe.
        const sigpipeMarker = join(artifact, '.marker-sigpipe');
        const sigpipeRun = spawnSync(
          hostSh,
          [
            '-c',
            `("${hostPythonPre}" -I "${EXEC_HELPER_SCRIPT}" "${sigpipeMarker}" "${hostSh}" -c 'while printf "y\\n"; do :; done' 2>/dev/null; echo "RC=$?" >&2) | head -n 1 >/dev/null`,
          ],
          { encoding: 'utf8', timeout: 10000 },
        );
        expect(existsSync(sigpipeMarker)).toBe(true);
        expect(sigpipeRun.stderr.trim()).toBe('RC=141');
      }

      // wantMarker is the security property; a refusal's exact 126/127 split
      // differs between shells, so only a non-zero exit is pinned there.
      const cells = [
        ['abs-true', [truePath], true, 0],
        ['workload-exit-126', [hostSh, '-c', 'exit 126'], true, 126],
        ['workload-exit-127', [hostSh, '-c', 'exit 127'], true, 127],
        ['bare-builtin', ['true'], true, 0],
        ['bare-builtin-echo', ['echo', 'builtin-ran'], true, 0],
        ['missing-command', [join(fx, 'no-such-xyz')], false, null],
        ['directory-command', [join(fx, 'dircmd')], false, null],
        [
          'non-executable-file',
          [script('s4', '#!/bin/sh\nexit 0\n', 0o644)],
          false,
          null,
        ],
        [
          'missing-interpreter',
          [script('c5', '#!/nonexistent-interp-xyz\nexit 0\n')],
          false,
          null,
        ],
        [
          'interpreter-is-directory',
          [script('s2', `#!${join(fx, 'dirinterp')}\nexit 0\n`)],
          false,
          null,
        ],
        [
          'interpreter-non-executable',
          [script('s16', `#!${nonExecInterp}\nexit 0\n`)],
          false,
          null,
        ],
        [
          'chained-broken-shebang',
          [script('s3', `#!${brokenChain}\nexit 0\n`)],
          false,
          null,
        ],
        ['cyclic-shebang', [cycA], false, null],
        ['plain-script', [script('s8', '#!/bin/sh\nexit 0\n')], true, 0],
        ['env-sh', [script('s7', '#!/usr/bin/env sh\nexit 0\n')], true, 0],
        [
          'env-missing-target',
          [script('s12', '#!/usr/bin/env no-such-tool-xyz\nexit 0\n')],
          false,
          null,
        ],
        [
          'env-absolute-directory',
          [script('n1g', `#!/usr/bin/env ${join(fx, 'dirinterp')}\nexit 0\n`)],
          false,
          null,
        ],
        [
          'env-no-target',
          [script('s20', '#!/usr/bin/env\nexit 0\n')],
          false,
          null,
        ],
        [
          'env-S-missing',
          [script('g1', '#!/usr/bin/env -S no-such-tool-xyz\nexit 0\n')],
          false,
          null,
        ],
        [
          'env-split-string-missing',
          [
            script(
              'g2',
              '#!/usr/bin/env --split-string=no-such-tool-xyz\nexit 0\n',
            ),
          ],
          false,
          null,
        ],
        [
          'env-S-option-then-missing',
          [
            script(
              's18',
              '#!/usr/bin/env -S -u RIG_UNSET no-such-tool-xyz\nexit 0\n',
            ),
          ],
          false,
          null,
        ],
        [
          'env-option-without-S',
          [script('s11', '#!/usr/bin/env -i sh\nexit 0\n')],
          false,
          null,
        ],
        [
          'env-S-attached',
          [script('s15', '#!/usr/bin/env -Ssh\nexit 0\n')],
          true,
          0,
        ],
        // Disclosed over-refusal: this runs, but telling an option argument
        // from the program needs env's own option grammar. Scanning past the
        // unresolvable word instead certified `-S <absent> sh`, which does
        // not run, so the fail-closed side is taken.
        [
          'env-S-option-then-program',
          [script('g4', '#!/usr/bin/env -S -u RIG_UNSET sh\nexit 0\n')],
          false,
          null,
        ],
        [
          'env-S-absent-then-resolvable',
          [script('f22', '#!/usr/bin/env -S no-such-tool-xyz sh\nexit 0\n')],
          false,
          null,
        ],
        // No env option but -S is modelled. Skipping an unknown one certified
        // a round env refuses with 125, and `-u sh` makes env take sh as the
        // option argument and re-exec the script forever.
        [
          'env-S-unknown-option',
          [script('f31a', '#!/usr/bin/env -S -x sh\nexit 0\n')],
          false,
          null,
        ],
        [
          'env-S-unknown-long-option',
          [script('f31b', '#!/usr/bin/env -S --bogus sh\nexit 0\n')],
          false,
          null,
        ],
        [
          'env-S-option-swallows-program',
          [script('f32', '#!/usr/bin/env -S -u sh\nexit 0\n')],
          false,
          null,
        ],
        // Non-empty assignment names before `=` work in POSIX setenv / BSD / GNU
        // env, while an empty name (`=foo`) is rejected by POSIX/BSD env and
        // must fail closed rather than relying on GNU putenv.
        [
          'env-S-assignment-digit-name',
          [script('f33a', '#!/usr/bin/env -S 9A=1 sh\nexit 0\n')],
          true,
          0,
        ],
        [
          'env-S-assignment-empty-name',
          [script('f33b', '#!/usr/bin/env -S =foo sh\nexit 0\n')],
          false,
          null,
        ],
        [
          'env-S-assignment-dash-name',
          [script('f33c', '#!/usr/bin/env -S A-b=1 sh\nexit 0\n')],
          true,
          0,
        ],
        // Without -S the tail is one argument, so an assignment there is not
        // split off: env re-execs the script forever. Measured as a hang.
        [
          'env-no-S-assignment',
          [script('f28', '#!/usr/bin/env FOO=1 sh\nexit 0\n')],
          false,
          null,
        ],
        // exec cannot run a builtin portably: dash refuses cd/eval/umask and
        // bash refuses eval. `eval` has no external counterpart anywhere.
        ['bare-builtin-no-external', ['eval'], false, null],
        ...(existsSync('/usr/bin/echo')
          ? [
              [
                'path-entry-not-executable',
                ['echo', 'skipped-unexecutable'],
                true,
                0,
                {},
                `${nonExecBin}:/usr/bin:/bin`,
              ],
            ]
          : []),
        // A leading NAME=VALUE is an assignment env applies, not the program.
        [
          'env-S-assignment',
          [script('f25a', '#!/usr/bin/env -S FOO=1 sh\nexit 0\n')],
          true,
          0,
        ],
        [
          'env-S-two-assignments',
          [script('f25b', '#!/usr/bin/env -S A=1 B=2 sh\nexit 0\n')],
          true,
          0,
        ],
        [
          'env-S-assignment-then-absent',
          [
            script(
              'f25c',
              '#!/usr/bin/env -S FOO=1 no-such-tool-xyz\nexit 0\n',
            ),
          ],
          false,
          null,
        ],
        // env execs through PATH and cannot run a shell builtin. `:` has no
        // external counterpart on any host, unlike cd, which some ship.
        [
          'env-target-builtin-without-external',
          [script('f26', '#!/usr/bin/env -S :\nexit 0\n')],
          false,
          null,
        ],
        // The mirror case: command -v prefers the builtin, but an external
        // file of the same name exists and env execs that, so it runs.
        ...(existsSync('/usr/bin/echo')
          ? [
              [
                'env-target-builtin-with-external',
                [script('f26b', '#!/usr/bin/env -S echo\nexit 0\n')],
                true,
                0,
              ],
            ]
          : []),
        // Positive control: unquoted multi-word -S passes flags to the target
        // and runs the script body.
        [
          'env-S-multiword-unquoted',
          [script('s17u', '#!/usr/bin/env -S sh -e\nexit 0\n')],
          true,
          0,
        ],
        // 7453452807 #1: embedded NUL in env -S assignment makes CPython raise
        // ValueError before entering kernel execve; child must report failure on
        // the error pipe rather than closing w_fd with empty EOF.
        [
          'nul-byte-env-value-error',
          [
            (() => {
              const p = join(fx, 'nul-env-valerr');
              writeFileSync(
                p,
                Buffer.concat([
                  Buffer.from('#!/usr/bin/env -S FOO=a'),
                  Buffer.from([0x00]),
                  Buffer.from('b sh\necho RAN\n'),
                ]),
              );
              chmodSync(p, 0o755);
              return p;
            })(),
          ],
          false,
          null,
        ],
        // R11-1 Entrance (a): any quote, backslash, or `$` in an env -S line
        // is refused instead of approximating env -S's own grammar.
        [
          'env-S-quoted-bridge',
          [
            script(
              'r11a1',
              '#!/usr/bin/env -S sh -c "echo BRIDGE"\necho BODY-RAN\n',
            ),
          ],
          false,
          null,
        ],
        [
          'env-S-quoted-missing-cmd',
          [script('r11a2', '#!/usr/bin/env -S sh -c "no-such-tool"\nexit 0\n')],
          false,
          null,
        ],
        [
          'env-S-backslash',
          [script('r11a3', '#!/usr/bin/env -S sh\\ -e\nexit 0\n')],
          false,
          null,
        ],
        [
          'env-S-dollar',
          [script('r11a4', '#!/usr/bin/env -S $SHELL\nexit 0\n')],
          false,
          null,
        ],
        [
          'env-S-quoted-program',
          [script('s19', '#!/usr/bin/env -S "sh"\nexit 0\n')],
          false,
          null,
        ],
        [
          'env-S-quoted-span',
          [script('s14', '#!/usr/bin/env -S "sh -c \'exit 0\'"\n')],
          false,
          null,
        ],
        [
          // The quoted span names a missing program, but a later word does
          // resolve: without the quote guard the scan would certify it.
          'env-S-quoted-span-then-real-word',
          [
            script(
              's21',
              '#!/usr/bin/env -S "no-such-tool-xyz -c" sh\nexit 0\n',
            ),
          ],
          false,
          null,
        ],
        // R11-1 Entrance (b): the env interpreter position itself must be an
        // existing, executable regular file at an absolute path (and walked if
        // it is itself a script).
        [
          'env-binary-missing',
          [
            script(
              'r11b1',
              `#!${join(envHostileDir, 'missing', 'env')} -S sh\nexit 0\n`,
            ),
          ],
          false,
          null,
        ],
        [
          'env-binary-not-executable',
          [script('r11b2', `#!${nonExecEnv} -S sh\nexit 0\n`)],
          false,
          null,
        ],
        [
          'env-binary-is-directory',
          [script('r11b3', `#!${dirEnv} -S sh\nexit 0\n`)],
          false,
          null,
        ],
        [
          'env-binary-broken-shebang',
          [script('r11b4', `#!${brokenEnvScript} -S sh\nexit 0\n`)],
          false,
          null,
        ],
        [
          'env-binary-relative',
          [script('r11b5', '#!env -S sh\nexit 0\n')],
          false,
          null,
        ],
        [
          'env-node-bound',
          [script('n1c', '#!/usr/bin/env node\nconsole.log("env-node-ran")\n')],
          true,
          0,
        ],
        // `command -v -v` succeeds with empty output; treating that as a
        // builtin certified a round whose exec then failed on the option.
        ['option-shaped-word', ['-v'], false, null],
        // Both bash and dash reset IFS at startup rather than importing it,
        // so a caller-supplied IFS cannot change how the shebang is split.
        // Pinned as a behaviour control, not as a guard witness.
        [
          'ifs-injected-plain-script',
          [script('ifs1', '#!/bin/sh\nexit 0\n')],
          true,
          0,
          { IFS: ':' },
        ],
        [
          'ifs-injected-env-missing',
          [script('ifs2', '#!/usr/bin/env no-such-tool-xyz\nexit 0\n')],
          false,
          null,
          { IFS: ':' },
        ],
        // Without the shebang reader the chain check must fail closed rather
        // than silently pass.
        [
          'shebang-reader-absent',
          [script('noread', '#!/nonexistent-interp-xyz\nexit 0\n')],
          false,
          null,
          {},
          '/nonexistent-bin',
        ],
        // Without -S the kernel hands env the whole tail as one argument, so
        // a multi-word tail names a program that does not exist.
        [
          'env-multiword-without-S',
          [script('etwa', '#!/usr/bin/env sh -c "exit 0"\n')],
          false,
          null,
        ],
        // R11-1: UTF-8 BOM before `#!` fails raw kernel execve with ENOEXEC
        // (no `/bin/sh` ENOEXEC fallback), so no marker is written.
        ['utf8-bom-shebang', [bomScript], false, null],
        ['alias-env-missing-target', [aliasEnvMissing], false, null],
        // Empty `#!` also fails raw kernel execve with ENOEXEC (no shell
        // ENOEXEC fallback), so it is consistently refused.
        ['empty-shebang-body', [script('esb', '#!\nexit 0\n')], false, null],
        // Direct `#!` chain that reaches OS `env` with a missing target must
        // fail before O_CLOEXEC closes.
        ['direct-chain-into-env-missing', [directIntoEnvOuter], false, null],
        // 7449917662 #1: ELF with a missing PT_INTERP dynamic loader fails in
        // kernel execve with ENOENT, both directly and through `#!/usr/bin/env`.
        ...(brokenElf
          ? [
              ['broken-elf-missing-loader', [brokenElf], false, null],
              ['env-pointing-to-broken-elf', [envBrokenElf], false, null],
            ]
          : []),
        // The kernel resolves a #! interpreter as a path, never through PATH:
        // #!sh is ENOENT even though sh resolves in the wrapper's own shell.
        [
          'relative-interpreter',
          [script('relint', '#!sh\nexit 0\n')],
          false,
          null,
        ],
        [
          'interpreter-with-args',
          [script('iwa', '#!/bin/sh -e\nexit 0\n')],
          true,
          0,
        ],
        // Linux passes the whole shebang tail as one argv entry, so `/bin/sh`
        // rejects `"-e -x"` and exits non-zero (1 on bash, 2 on dash). Darwin
        // splits the tail on whitespace, so the same script runs and exits 0;
        // the marker still proves the workload ran.
        [
          'interpreter-two-args',
          [script('i2a', '#!/bin/sh -e -x\nexit 0\n')],
          true,
          process.platform === 'darwin' ? 0 : null,
        ],
        // Shebang content is never parsed by a shell, so metacharacters fail
        // in kernel execve with ENOENT and never trigger the canary.
        [
          'shebang-semicolon',
          [script('inj1', `#!/bin/sh; touch ${injectionCanary}\nexit 0\n`)],
          false,
          null,
        ],
        [
          'shebang-command-substitution',
          [script('inj2', `#!/bin/sh$(touch ${injectionCanary})\nexit 0\n`)],
          false,
          null,
        ],
        [
          'shebang-backtick',
          [script('inj3', `#!/bin/sh\`touch ${injectionCanary}\`\nexit 0\n`)],
          false,
          null,
        ],
        ['shebang-glob', [script('inj4', '#!/bin/*\nexit 0\n')], false, null],
        [
          'S-as-last-word',
          [script('slast', '#!/usr/bin/env -S\nexit 0\n')],
          false,
          null,
        ],
        // A chain deeper than the bound is refused, and must not hang.
        ['deep-env-chain-runs', [deepEnvChain], true, 0],
        // A direct `#!` chain within the kernel's recursion bound runs (marker
        // + exit 0) only on Linux, which recurses the chain inside one execve;
        // XNU refuses a second level of interpretation. The past-bound cell
        // asserts the refusal (no marker, non-zero exit), which both kernels
        // produce for a chain past the bound, so it runs on both.
        ['direct-chain-past-kernel-bound', [directChainTooDeep], false, null],
        ...(process.platform === 'linux'
          ? [['direct-chain-within-kernel-bound', [directChainOk], true, 0]]
          : []),
        // Kernel-observed execve runs perl `-w -T` without hand-rolled
        // over-refusal, alongside combined `-wT`.
        ...(existsSync('/usr/bin/perl')
          ? [
              [
                'perl-two-option-words',
                [script('pl1', '#!/usr/bin/perl -w -T\nexit 0;\n')],
                true,
                0,
              ],
              [
                'perl-combined-options',
                [script('pl2', '#!/usr/bin/perl -wT\nexit 0;\n')],
                true,
                0,
              ],
            ]
          : []),
        [
          'shebang-reader-broken',
          [script('brokenread', '#!/nonexistent-interp-xyz\nexit 0\n')],
          false,
          null,
          {},
          `${shadowBin}:/usr/bin:/bin`,
        ],
      ];

      const hostPython = [
        '/usr/bin/python3',
        '/usr/local/bin/python3',
        '/opt/homebrew/bin/python3',
      ].find((p) => existsSync(p));
      expect(hostPython).toBeTruthy();

      const shells = [
        ...new Set(['/usr/bin/sh', '/bin/sh', '/bin/dash', '/usr/bin/dash']),
      ].filter((p) => existsSync(p));
      expect(shells.length).toBeGreaterThan(0);
      for (const shell of shells) {
        for (const [
          name,
          command,
          wantMarker,
          wantExit,
          extraEnv = {},
          pathOverride = null,
        ] of cells) {
          const plan = buildBwrapLaunchPlan({
            runId: 'bw-execprobe-01',
            prCloneDir: clone,
            artifactDir: artifact,
            command,
            prlimitPath: '/usr/bin/prlimit',
            hostHome: home,
            envVars: extraEnv,
          });
          const shIdx = plan.argv.indexOf('/usr/bin/sh');
          expect(shIdx, name).toBeGreaterThan(-1);
          expect(plan.argv[shIdx + 1], name).toBe('-c');
          const marker = join(
            artifact,
            `.marker-${name}-${shell.replace(/\//g, '_')}`,
          );
          const label = `${name} under ${shell}`;
          const hostWrapper = plan.argv[shIdx + 2]
            .replace('/usr/bin/python3', hostPython)
            .replace(EXEC_HELPER_GUEST_PATH, EXEC_HELPER_SCRIPT);
          const run = spawnSync(
            shell,
            ['-c', hostWrapper, marker, ...command],
            {
              encoding: 'utf8',
              cwd: fx,
              timeout: 20000,
              env: {
                ...process.env,
                ...extraEnv,
                PATH:
                  pathOverride ??
                  `${dirname(process.execPath)}:${process.env.PATH}`,
              },
            },
          );
          expect(existsSync(injectionCanary), `${label} canary`).toBe(false);
          expect(existsSync(marker), `${label} marker`).toBe(wantMarker);
          if (wantMarker && wantExit !== null) {
            expect(run.status, `${label} exit`).toBe(wantExit);
          } else {
            expect(run.status, `${label} exit`).not.toBe(0);
          }
          if (name === 'env-node-bound') {
            expect(run.stdout).toContain('env-node-ran');
          }
          if (name === 'bare-builtin-echo') {
            expect(run.stdout).toContain('builtin-ran');
          }
        }
      }
    },
  );
});

const liveProbe =
  process.platform === 'linux' ? probeBwrapCapabilities() : { ok: false };

describe.skipIf(!liveProbe.ok)(
  'verify-pr-bwrap-host live Linux integration',
  () => {
    it('proves seccomp nested-userns enforcement via A/B (--preflight vs --no-seccomp)', () => {
      const withSeccomp = probeBwrapCapabilities({ seccomp: true });
      expect(withSeccomp.ok).toBe(true);
      expect(withSeccomp.bwrapAvailable).toBe(true);
      expect(withSeccomp.minimalRootObserved).toBe(true);
      for (const ns of BWRAP_REQUIRED_NAMESPACES) {
        expect(withSeccomp.namespacesUnshared).toContain(ns);
      }
      expect(withSeccomp.seccompSupported).toBe(true);
      expect(withSeccomp.seccompNestedUsernsBlocked).toBe(true);
      expect(withSeccomp.resourceBudgetMode).toBe('prlimit-only');
      expect(typeof withSeccomp.hostCgroupV2Delegated).toBe('boolean');

      const withoutSeccomp = probeBwrapCapabilities({ seccomp: false });
      expect(withoutSeccomp.ok).toBe(true);
      expect(withoutSeccomp.seccompSupported).toBe(false);
      expect(withoutSeccomp.seccompNestedUsernsBlocked).toBe(false);

      // F4 regression: probing a custom bwrap binary outside /usr must bind-mount
      // that exact binary and flip seccompNestedUsernsBlocked cleanly when the host
      // allows unprivileged userns on relocated binaries (Ubuntu 24.04+ AppArmor
      // profile `/etc/apparmor.d/bwrap` restricts userns exclusively to `/usr/bin/bwrap`,
      // in which case the relocated copy must fail closed cleanly).
      const customDir = makeTempDir('vbw-custom-bin-');
      const customBwrap = join(customDir, 'custom-bwrap');
      copyFileSync(withSeccomp.bwrapPath, customBwrap);
      const relocatedAllowed =
        spawnSync(
          customBwrap,
          ['--unshare-user', '--ro-bind', '/', '/', '--', '/usr/bin/true'],
          { encoding: 'utf8', timeout: 5000 },
        ).status === 0;
      const customWith = probeBwrapCapabilities({
        bwrapBin: customBwrap,
        seccomp: true,
      });
      if (relocatedAllowed) {
        const customWithout = probeBwrapCapabilities({
          bwrapBin: customBwrap,
          seccomp: false,
        });
        expect(customWith.ok).toBe(true);
        expect(customWith.seccompNestedUsernsBlocked).toBe(true);
        expect(customWithout.ok).toBe(true);
        expect(customWithout.seccompNestedUsernsBlocked).toBe(false);
      } else {
        expect(customWith.ok).toBe(false);
        expect(customWith.reasons.length).toBeGreaterThan(0);
      }

      // CLI --preflight exits 0 and emits valid JSON.
      const cli = spawnSync(process.execPath, [BWRAP_SCRIPT, '--preflight'], {
        encoding: 'utf8',
      });
      expect(cli.status).toBe(0);
      const parsed = JSON.parse(cli.stdout);
      expect(parsed.ok).toBe(true);
      expect(parsed.seccompNestedUsernsBlocked).toBe(true);
    });

    it('blocks nested CLONE_NEWUSER while allowing Node worker_threads, hides host HOME/symlinks, isolates net, and bridges UDS model proxy with token revocation', async () => {
      const root = makeTempDir('vbw-e2e-');
      const ctxDir = join(root, 'ctx');
      const launcherDir = join(root, 'launcher');
      const prClone = join(root, 'pr-clone');
      let headOid = initGitPrClone(prClone);
      // Symlink inside /work attempting to escape to host HOME. Committed
      // before the context is written so the checkout is clean at launch: the
      // launcher refuses a tree that diverges from the recorded head, and a
      // committed hostile symlink is the stronger form of this attack anyway.
      const hostHome = process.env.HOME;
      if (hostHome) {
        symlinkSync(hostHome, join(prClone, 'escape-home'));
        headOid = commitFixtureTree(prClone, 'escape-home fixture');
      }
      const artifactDir = join(
        prClone,
        'tmp',
        'pr18900-verify-20261201-120001',
      );
      mkdirSync(ctxDir, { recursive: true });
      mkdirSync(artifactDir, { recursive: true });

      const ctx = writePublishableHostContext(ctxDir, { headRefOid: headOid });
      seedPassingArtifacts(artifactDir, headOid);

      // Spin up a real host-side upstream HTTP server for createModelProxy.
      let receivedAuth = null;
      const upstream = createHttpServer((req, res) => {
        receivedAuth = req.headers.authorization ?? null;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, model: 'test-model' }));
      });
      await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
      const upstreamPort = upstream.address().port;
      cleanups.push(() => upstream.close());

      const { toolchainBinds, nodeCmd } = nodeToolchainForHost();
      const probeScript = `
        const fs = require('node:fs');
        const http = require('node:http');
        const net = require('node:net');
        const os = require('node:os');
        const { spawnSync } = require('node:child_process');
        const { Worker } = require('node:worker_threads');

        (async () => {
          // 1. Node worker_threads must work under clone3 -> ENOSYS fallback.
          const workerMsg = await new Promise((resolve, reject) => {
            const w = new Worker('const { parentPort } = require("node:worker_threads"); parentPort.postMessage(40 + 2);', { eval: true });
            w.once('message', resolve);
            w.once('error', reject);
          });

          // 2. Nested bwrap userns must be denied by seccomp.
          const nested = spawnSync('/usr/bin/bwrap', ['--unshare-user', '--ro-bind', '/', '/', '--', '/usr/bin/true'], { encoding: 'utf8' });

          // 3. Host loopback TCP must fail under --unshare-net.
          const hostTcp = await new Promise((resolve) => {
            const s = net.connect({ host: '127.0.0.1', port: ${upstreamPort}, timeout: 1000 });
            s.on('connect', () => { s.destroy(); resolve('CONNECTED'); });
            s.on('error', (e) => resolve(e.code));
            s.on('timeout', () => { s.destroy(); resolve('TIMEOUT'); });
          });

          // 4. UDS model proxy must relay POST /v1/chat/completions with per-round token and without real API key.
          const proxyResp = await new Promise((resolve) => {
            const payload = JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'ping' }] });
            const req = http.request({
              socketPath: process.env.QWEN_VERIFY_PROXY_SOCKET,
              path: '/v1/chat/completions',
              method: 'POST',
              headers: {
                authorization: 'Bearer ' + process.env.QWEN_VERIFY_PROXY_TOKEN,
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
              },
            }, (res) => {
              let body = '';
              res.on('data', (c) => body += c);
              res.on('end', () => resolve({ status: res.statusCode, body }));
            });
            req.on('error', (e) => resolve({ error: e.code }));
            req.end(payload);
          });

          console.log(JSON.stringify({
            workerMsg,
            nestedStatus: nested.status,
            hostHomeVisible: ${JSON.stringify(Boolean(hostHome))} ? fs.existsSync(${JSON.stringify(hostHome ?? '/nonexistent')}) : false,
            escapeSymlinkVisible: fs.existsSync('/work/escape-home'),
            sslPrivateVisible: fs.existsSync('/etc/ssl/private'),
            pkiPrivateVisible: fs.existsSync('/etc/pki/tls/private'),
            sslCertsEntries: fs.existsSync('/etc/ssl/certs') ? fs.readdirSync('/etc/ssl/certs') : [],
            pkiCertsEntries: fs.existsSync('/etc/pki/tls/certs') ? fs.readdirSync('/etc/pki/tls/certs') : [],
            caCertsReadable: [
              '/etc/ssl/certs/ca-certificates.crt',
              '/etc/ssl/certs/ca-bundle.crt',
              '/etc/pki/tls/certs/ca-bundle.crt',
              '/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem',
            ].some((p) => fs.existsSync(p) && fs.readFileSync(p, 'utf8').length > 1000),
            guestKeyPresent: Boolean(process.env.OPENAI_API_KEY),
            guestKeyIsRoundToken: Boolean(process.env.OPENAI_API_KEY) && process.env.OPENAI_API_KEY === process.env.QWEN_VERIFY_PROXY_TOKEN,
            guestKeyHasHostSecret: (process.env.OPENAI_API_KEY ?? '').includes('sk-host-only-secret'),
            userInfoOk: os.userInfo().username === 'verify',
            sandboxHostname: os.hostname(),
            hostTcp,
            proxyResp,
          }));
        })().catch((err) => { console.error(err); process.exit(1); });
      `;

      const out = await runBwrapRound({
        contextPath: ctx.path,
        contextSha256: ctx.sha256,
        launcherDir,
        artifactDir,
        prCloneDir: prClone,
        toolchainBinds,
        proxyOptions: {
          upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
          apiKey: 'sk-host-only-secret',
          maxRequests: 10,
        },
        command: [nodeCmd, '-e', probeScript],
        runChecker: true,
        verifyLivePid: true,
      });

      expect(out.errors).toEqual([]);
      expect(out.ok).toBe(true);
      expect(out.exitCode).toBe(0);
      expect(out.checkerExitCode).toBe(0);

      const observed = JSON.parse(out.stdout.trim());
      expect(observed.workerMsg).toBe(42);
      expect(observed.nestedStatus).not.toBe(0);
      expect(observed.hostHomeVisible).toBe(false);
      expect(observed.escapeSymlinkVisible).toBe(false);
      expect(observed.sslPrivateVisible).toBe(false);
      expect(observed.pkiPrivateVisible).toBe(false);
      expect(
        [...observed.sslCertsEntries, ...observed.pkiCertsEntries].some((f) =>
          /\.key$/i.test(f),
        ),
      ).toBe(false);
      expect(observed.caCertsReadable).toBe(true);
      // The guest key is the per-round proxy token, never the host's upstream
      // key: the provider needs a key to start, and the proxy swaps it out.
      expect(observed.guestKeyPresent).toBe(true);
      expect(observed.guestKeyIsRoundToken).toBe(true);
      expect(observed.guestKeyHasHostSecret).toBe(false);
      expect(observed.userInfoOk).toBe(true);
      expect(observed.sandboxHostname).toBe('verify-bwrap');
      expect(observed.hostTcp).toBe('ECONNREFUSED');
      expect(observed.proxyResp.status).toBe(200);
      expect(JSON.parse(observed.proxyResp.body)).toEqual({
        ok: true,
        model: 'test-model',
      });
      expect(receivedAuth).toBe('Bearer sk-host-only-secret');

      // Teardown artifacts: token revoked, scratch deleted, host record + boundary written.
      expect(isTokenFileRevoked(join(launcherDir, 'proxy-token.json'))).toBe(
        true,
      );
      expect(existsSync(join(launcherDir, 'scratch'))).toBe(false);
      expect(out.executionRecordPath).toBe(
        join(launcherDir, 'execution-record.json'),
      );
      expect(out.boundaryPath).toBe(join(artifactDir, 'boundary.json'));

      const execRec = JSON.parse(readFileSync(out.executionRecordPath, 'utf8'));
      expect(execRec.backend).toBe('bwrap');
      expect(execRec.executionClass).toBe('trusted-shared-kernel');
      expect(execRec.teardownStatus).toBe('destroyed');
      expect(execRec.diskDestroyed).toBe(true);
      expect(execRec.tokenRevoked).toBe(true);
      expect(execRec.workerExitEvidence).toBe('absent');
      expect(execRec.bwrapIsolation.minimalRoot).toBe(true);
      expect(execRec.bwrapIsolation.seccompNestedUsernsBlocked).toBe(true);

      const boundary = JSON.parse(readFileSync(out.boundaryPath, 'utf8'));
      expect(boundary.mode).toBe('bwrap');
      expect(boundary.backend).toBe('bwrap');
      expect(boundary.writtenAfterTeardown).toBe(true);
      expect(boundary.executionRecordSha256).toBe(out.executionRecordSha256);
    });

    it('R1: certifies a workload that ran and returned non-zero, but never one that failed to start', () => {
      for (const [label, cmd, shouldCertify, setup] of [
        ['true', ['/usr/bin/true'], true],
        ['false', ['/usr/bin/false'], true],
        ['sh-exit-7', ['/usr/bin/sh', '-c', 'exit 7'], true],
        // Negative control for the F1 fix: a workload that really ran and
        // exited 126/127 itself must still be certified. Refusing on the exit
        // code alone would punish these two.
        ['sh-exit-126', ['/usr/bin/sh', '-c', 'exit 126'], true],
        ['sh-exit-127', ['/usr/bin/sh', '-c', 'exit 127'], true],
        ['exec-missing', ['/nonexistent-r1-probe-xyz'], false],
        // F1 (round-20): resolvability is not executability. Both shapes below
        // resolve under `command -v`, so the marker used to be written before
        // exec failed and the round was certified anyway.
        [
          'bad-interpreter',
          ['/usr/bin/true'],
          false,
          (artifactDir, guestArt) => {
            const p = join(artifactDir, 'bad-interp.sh');
            writeFileSync(p, '#!/nonexistent-r1-interp\necho hi\n');
            chmodSync(p, 0o755);
            return [`${guestArt}/bad-interp.sh`];
          },
        ],
        [
          'directory-command',
          ['/usr/bin/true'],
          false,
          (artifactDir, guestArt) => {
            mkdirSync(join(artifactDir, 'a-directory'), { recursive: true });
            return [`${guestArt}/a-directory`];
          },
        ],
        // N1 (round-21): an `env` shebang resolves to env, which exists; the
        // target is what may be absent. Both shapes must be refused.
        [
          'env-missing-target',
          ['/usr/bin/true'],
          false,
          (artifactDir, guestArt) => {
            const p = join(artifactDir, 'env-missing.sh');
            writeFileSync(
              p,
              '#!/usr/bin/env nonexistent-r21-target\necho hi\n',
            );
            chmodSync(p, 0o755);
            return [`${guestArt}/env-missing.sh`];
          },
        ],
        // The realistic form is `#!/usr/bin/env node` with no node toolchain
        // bound, but whether node resolves depends on the host's /usr/bin, so
        // the hostile arm uses a target that is absent by construction. The
        // positive control below covers the resolvable-target case.
        [
          'env-second-missing',
          ['/usr/bin/true'],
          false,
          (artifactDir, guestArt) => {
            const p = join(artifactDir, 'env-second.sh');
            writeFileSync(p, '#!/usr/bin/env another-absent-r21-target\n');
            chmodSync(p, 0o755);
            return [`${guestArt}/env-second.sh`];
          },
        ],
      ]) {
        const root = makeTempDir('vbw-r1-');
        const ctxDir = join(root, 'ctx');
        const launcherDir = join(root, 'launcher');
        const prClone = join(root, 'pr-clone');
        const headOid = initGitPrClone(prClone);
        const artifactDir = join(
          prClone,
          'tmp',
          'pr18900-verify-20261201-120002',
        );
        mkdirSync(ctxDir, { recursive: true });
        mkdirSync(artifactDir, { recursive: true });
        const ctx = writeHostContext(ctxDir, { headRefOid: headOid });
        seedPassingArtifacts(artifactDir, headOid);
        const actualCmd = setup
          ? setup(artifactDir, '/work/tmp/pr18900-verify-20261201-120002')
          : cmd;
        const res = spawnSync(
          process.execPath,
          [
            BWRAP_SCRIPT,
            'run',
            '--context',
            ctx.path,
            '--context-sha256',
            ctx.sha256,
            '--launcher-dir',
            launcherDir,
            '--artifact-dir',
            artifactDir,
            '--pr-clone',
            prClone,
            '--',
            ...actualCmd,
          ],
          { encoding: 'utf8', timeout: 60000 },
        );
        let parsed = null;
        try {
          parsed = JSON.parse(res.stdout);
        } catch {
          parsed = { parseError: true };
        }
        const recPath = join(launcherDir, 'execution-record.json');
        const rec = existsSync(recPath)
          ? JSON.parse(readFileSync(recPath, 'utf8'))
          : null;
        const boundaryExists = existsSync(join(artifactDir, 'boundary.json'));
        expect(rec, `${label}: execution record written`).not.toBeNull();
        if (shouldCertify) {
          expect(res.status, label).toBe(0);
          expect(parsed.ok, label).toBe(true);
          expect(rec.outputStatus, label).toBe('complete');
          expect(boundaryExists, label).toBe(true);
        } else {
          // bwrap started but the command never resolved: no boundary may be
          // declared, and the record must not claim a complete round.
          expect(res.status, label).not.toBe(0);
          expect(parsed.ok, label).toBe(false);
          expect(rec.outputStatus, label).toBe('failed');
          expect(boundaryExists, label).toBe(false);
          expect(parsed.errors.join('\n'), label).toMatch(
            /workload never started/,
          );
        }
        // The marker is round-local evidence, never a leftover artifact.
        expect(existsSync(join(artifactDir, ROUND_START_MARKER)), label).toBe(
          false,
        );
      }

      // A marker the PR itself committed (or an earlier round left behind)
      // must not certify a workload that never ran: the host clears it before
      // launch, so only this round's sandbox can recreate it.
      const root = makeTempDir('vbw-r1-stale-');
      const ctxDir = join(root, 'ctx');
      const prClone = join(root, 'pr-clone');
      const headOid = initGitPrClone(prClone);
      const artifactDir = join(prClone, 'tmp', 'pr18900-verify-stale');
      mkdirSync(ctxDir, { recursive: true });
      mkdirSync(artifactDir, { recursive: true });
      const ctx = writeHostContext(ctxDir, { headRefOid: headOid });
      seedPassingArtifacts(artifactDir, headOid);
      writeFileSync(join(artifactDir, ROUND_START_MARKER), '');
      const stale = spawnSync(
        process.execPath,
        [
          BWRAP_SCRIPT,
          'run',
          '--context',
          ctx.path,
          '--context-sha256',
          ctx.sha256,
          '--launcher-dir',
          join(root, 'launcher'),
          '--artifact-dir',
          artifactDir,
          '--pr-clone',
          prClone,
          '--',
          '/nonexistent-r1-stale-xyz',
        ],
        { encoding: 'utf8', timeout: 60000 },
      );
      expect(stale.status).not.toBe(0);
      expect(JSON.parse(stale.stdout).ok).toBe(false);
      expect(existsSync(join(artifactDir, 'boundary.json'))).toBe(false);
    });

    it('R10-1/2: a swapped artifact dir cannot redirect the marker, and a standalone artifact dir loses a forged boundary', async () => {
      const root = makeTempDir('vbw-r10-');
      const ctxDir = join(root, 'ctx');
      mkdirSync(ctxDir, { recursive: true });

      // R10-2: --artifact-dir disjoint from both the clone and the launcher.
      const clone2 = join(root, 'c2');
      const head2 = initGitPrClone(clone2);
      const art2 = join(root, 'art2');
      mkdirSync(art2, { recursive: true });
      seedPassingArtifacts(art2, head2);
      const ctx2 = writeHostContext(ctxDir, { headRefOid: head2 });
      const forged = await runBwrapRound({
        contextPath: ctx2.path,
        contextSha256: ctx2.sha256,
        artifactDir: art2,
        prCloneDir: clone2,
        launcherDir: join(root, 'l2'),
        command: [
          '/usr/bin/sh',
          '-c',
          `rm -f /artifacts/.verify-round-started; printf '{"mode":"container"}' > /artifacts/boundary.json; exit 0`,
        ],
      });
      expect(forged.ok).toBe(false);
      expect(existsSync(join(art2, 'boundary.json'))).toBe(false);

      // R10-1: a nested --artifact-dir shares the /work bind and gets no bind
      // of its own, so the round can replace /work/art with a relative symlink
      // (`ln -s victim /work/art`) that resolves on the host to <clone>/victim.
      // Without the realpath guard, post-round lstat+unlink follow the symlink
      // into victim and delete the host file. Removing the guard makes this red.
      const clone1 = join(root, 'c1');
      const head1 = initGitPrClone(clone1);
      const victim = join(clone1, 'victim');
      mkdirSync(victim, { recursive: true });
      const decoy = join(victim, '.verify-round-started');
      writeFileSync(decoy, 'host file the round must not delete');
      const art1 = join(clone1, 'art');
      mkdirSync(art1, { recursive: true });
      seedPassingArtifacts(art1, head1);
      commitFixtureTree(clone1, 'r10-1 fixture');
      const head1b = spawnSync('git', ['-C', clone1, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).stdout.trim();
      const ctx1 = writeHostContext(ctxDir, { headRefOid: head1b });
      const swapped = await runBwrapRound({
        contextPath: ctx1.path,
        contextSha256: ctx1.sha256,
        artifactDir: art1,
        prCloneDir: clone1,
        launcherDir: join(root, 'l1'),
        command: [
          '/usr/bin/sh',
          '-c',
          'rm -rf /work/art && ln -s victim /work/art; exit 0',
        ],
      });
      expect(swapped.ok).toBe(false);
      expect(existsSync(decoy)).toBe(true);
      expect(readFileSync(decoy, 'utf8')).toBe(
        'host file the round must not delete',
      );

      // The leaf shape: the round replaces the marker itself with a relative
      // symlink to a host file. The round must be refused and the target must
      // survive untouched.
      const clone4 = join(root, 'c4');
      const head4 = initGitPrClone(clone4);
      const target4 = join(clone4, 'host-secret.txt');
      writeFileSync(target4, 'must survive');
      const art4 = join(clone4, 'art');
      mkdirSync(art4, { recursive: true });
      seedPassingArtifacts(art4, head4);
      commitFixtureTree(clone4, 'r10-1 leaf fixture');
      const head4b = spawnSync('git', ['-C', clone4, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).stdout.trim();
      const ctx4 = writeHostContext(ctxDir, { headRefOid: head4b });
      const leaf = await runBwrapRound({
        contextPath: ctx4.path,
        contextSha256: ctx4.sha256,
        artifactDir: art4,
        prCloneDir: clone4,
        launcherDir: join(root, 'l4'),
        command: [
          '/usr/bin/sh',
          '-c',
          'rm -f /work/art/.verify-round-started; ln -s ../host-secret.txt /work/art/.verify-round-started; exit 0',
        ],
      });
      expect(leaf.ok).toBe(false);
      expect(existsSync(target4)).toBe(true);
      expect(readFileSync(target4, 'utf8')).toBe('must survive');
    });

    it('R14-1 + R12-2(ident) + F7: detects forged .git/index stat cache, ident-hidden edits, and returns structured refusal for symlinked .git/info/exclude', async () => {
      const root = makeTempDir('vbw-r14-');
      const ctxDir = join(root, 'ctx');
      mkdirSync(ctxDir, { recursive: true });

      // R14-1: overwrite a tracked file and forge .git/index's stat cache +
      // trailing SHA-1 while keeping HEAD's blob oid. Both git status and
      // git ls-files -v report clean; only the throwaway-index content pass
      // catches the tampering.
      const cloneIdx = join(root, 'c-idx');
      initGitPrClone(cloneIdx);
      const targetFile = join(cloneIdx, 'payload.txt');
      writeFileSync(targetFile, 'original-content\n');
      commitFixtureTree(cloneIdx, 'r14-1 base');
      const headIdx = spawnSync('git', ['-C', cloneIdx, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).stdout.trim();
      const artIdx = join(root, 'art-idx');
      mkdirSync(artIdx, { recursive: true });
      seedPassingArtifacts(artIdx, headIdx);
      const ctxIdx = writeHostContext(ctxDir, { headRefOid: headIdx });

      writeFileSync(targetFile, 'TAMPERED-payload-diff-size!\n');
      forgeIndexEntryStat(cloneIdx, 'payload.txt');

      // Negative controls: status and ls-files -v are both fooled by the forgery.
      expect(
        spawnSync('git', ['-C', cloneIdx, 'status', '--porcelain'], {
          encoding: 'utf8',
        }).stdout.trim(),
      ).toBe('');
      expect(
        spawnSync('git', ['-C', cloneIdx, 'ls-files', '-v'], {
          encoding: 'utf8',
        })
          .stdout.trim()
          .split('\n')
          .every((l) => l.startsWith('H ')),
      ).toBe(true);

      const forgedIdxOut = await runBwrapRound({
        contextPath: ctxIdx.path,
        contextSha256: ctxIdx.sha256,
        artifactDir: artIdx,
        prCloneDir: cloneIdx,
        launcherDir: join(root, 'l-idx'),
        command: ['/usr/bin/true'],
      });
      expect(forgedIdxOut.ok).toBe(false);
      expect(forgedIdxOut.errors.join('\n')).toMatch(
        /tracked content differs from HEAD at launch/,
      );

      // R12-2 `ident` channel: a tracked .gitattributes with `ident` makes
      // update-index --refresh collapse `$Id: PWNED! $` back to `$Id$`.
      // Clean expansion (`$Id: <blobOid> $`) must pass; tampered text must refuse.
      const cloneIdent = join(root, 'c-ident');
      initGitPrClone(cloneIdent);
      writeFileSync(join(cloneIdent, '.gitattributes'), 'ident.txt ident\n');
      const identFile = join(cloneIdent, 'ident.txt');
      writeFileSync(identFile, 'head $Id$ tail\n');
      commitFixtureTree(cloneIdent, 'r12-2 ident base');
      const headIdent = spawnSync(
        'git',
        ['-C', cloneIdent, 'rev-parse', 'HEAD'],
        { encoding: 'utf8' },
      ).stdout.trim();
      const blobOid = spawnSync(
        'git',
        ['-C', cloneIdent, 'rev-parse', 'HEAD:ident.txt'],
        { encoding: 'utf8' },
      ).stdout.trim();
      const artIdent = join(root, 'art-ident');
      mkdirSync(artIdent, { recursive: true });
      seedPassingArtifacts(artIdent, headIdent);
      const ctxIdent = writeHostContext(ctxDir, { headRefOid: headIdent });

      // Positive control: a real git checkout writes `$Id: <blobOid> $` and
      // updates the index; our ident check must accept that clean expansion.
      rmSync(identFile, { force: true });
      spawnSync(
        'git',
        [
          '-C',
          cloneIdent,
          '-c',
          'core.hooksPath=/dev/null',
          'checkout',
          '--',
          'ident.txt',
        ],
        { encoding: 'utf8' },
      );
      expect(readFileSync(identFile, 'utf8')).toBe(
        `head $Id: ${blobOid} $ tail\n`,
      );
      const cleanIdentOut = await runBwrapRound({
        contextPath: ctxIdent.path,
        contextSha256: ctxIdent.sha256,
        artifactDir: artIdent,
        prCloneDir: cloneIdent,
        launcherDir: join(root, 'l-ident-ok'),
        command: ['/usr/bin/true'],
      });
      expect(cleanIdentOut.ok).toBe(true);

      // Tampered ident payload: same 40-char span so size matches too; git
      // status is empty, ls-files is H, and even update-index --refresh
      // collapses it, so only raw-byte verification catches it.
      writeFileSync(
        identFile,
        `head $Id: ${'PWNED!'.padEnd(blobOid.length, 'x')} $ tail\n`,
      );
      expect(
        spawnSync('git', ['-C', cloneIdent, 'status', '--porcelain'], {
          encoding: 'utf8',
        }).stdout.trim(),
      ).toBe('');
      const tamperedIdentOut = await runBwrapRound({
        contextPath: ctxIdent.path,
        contextSha256: ctxIdent.sha256,
        artifactDir: artIdent,
        prCloneDir: cloneIdent,
        launcherDir: join(root, 'l-ident-bad'),
        command: ['/usr/bin/true'],
      });
      expect(tamperedIdentOut.ok).toBe(false);
      expect(tamperedIdentOut.errors.join('\n')).toMatch(
        /ident-attributed file differs from HEAD at launch/,
      );

      // Verify F7: a symlinked .git/info/exclude returns a structured refusal
      // `{ ok: false, errors }` instead of throwing out of runBwrapRound.
      const cloneExcl = join(root, 'c-excl');
      const headExcl = initGitPrClone(cloneExcl);
      const artExcl = join(root, 'art-excl');
      mkdirSync(artExcl, { recursive: true });
      seedPassingArtifacts(artExcl, headExcl);
      const ctxExcl = writeHostContext(ctxDir, { headRefOid: headExcl });
      const exclTarget = join(root, 'fake-exclude');
      writeFileSync(exclTarget, '*\n');
      const exclPath = join(cloneExcl, '.git', 'info', 'exclude');
      rmSync(exclPath, { force: true });
      symlinkSync(exclTarget, exclPath);
      const symExclOut = await runBwrapRound({
        contextPath: ctxExcl.path,
        contextSha256: ctxExcl.sha256,
        artifactDir: artExcl,
        prCloneDir: cloneExcl,
        launcherDir: join(root, 'l-excl'),
        command: ['/usr/bin/true'],
      });
      expect(symExclOut.ok).toBe(false);
      expect(symExclOut.errors.join('\n')).toMatch(
        /\.git\/info\/exclude could not be validated at launch/,
      );
    });

    it('R12-2: an ignore source written by an earlier round cannot hide a payload from the launch gate', async () => {
      const root = makeTempDir('vbw-r122-');
      const ctxDir = join(root, 'ctx');
      mkdirSync(ctxDir, { recursive: true });
      for (const [label, write] of [
        ['gitignore', (d) => writeFileSync(join(d, '.gitignore'), '*\n')],
        [
          'info-exclude',
          (d) => writeFileSync(join(d, '.git', 'info', 'exclude'), '*\n'),
        ],
      ]) {
        const clone = join(root, `c-${label}`);
        const head = initGitPrClone(clone);
        const art = join(root, `art-${label}`);
        mkdirSync(art, { recursive: true });
        seedPassingArtifacts(art, head);
        const ctx = writeHostContext(ctxDir, { headRefOid: head });
        // An untracked payload plus a hiding rule: status is empty and every
        // index entry is a plain H, so only the ignore-source gates catch it.
        writeFileSync(join(clone, 'payload.js'), 'module.exports = 1;\n');
        write(clone);
        expect(
          spawnSync('git', ['-C', clone, 'status', '--porcelain'], {
            encoding: 'utf8',
          }).stdout.trim(),
          label,
        ).toBe('');
        const out = await runBwrapRound({
          contextPath: ctx.path,
          contextSha256: ctx.sha256,
          artifactDir: art,
          prCloneDir: clone,
          launcherDir: join(root, `l-${label}`),
          command: ['/usr/bin/true'],
        });
        // The invariant is the refusal. Measured: with the two ignore-source
        // gates removed this same fixture returns ok=true and runs the hidden
        // payload, so this arm is load-bearing; which gate names the refusal
        // first is not part of the invariant.
        expect(out.ok, label).toBe(false);
        expect(out.errors.length, label).toBeGreaterThan(0);
      }
    });
    it('R6 fail-closed: a bridge that never signals readiness stops the workload before it starts', () => {
      const root = makeTempDir('vbw-r6-fc-');
      const prClone = join(root, 'pr-clone');
      initGitPrClone(prClone);
      const artifactDir = join(root, 'art');
      mkdirSync(artifactDir, { recursive: true });
      const plan = buildBwrapLaunchPlan({
        runId: 'r6-fail-closed',
        prCloneDir: prClone,
        artifactDir,
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
        proxySocketDir: null,
        proxyBridgePort: PROXY_BRIDGE_PORT,
        // Deterministic on any host: this interpreter does not exist, so the
        // bridge can never start and never write its readiness file.
        guestNodePath: '/nonexistent-r6-node',
      });
      const dashDash = plan.argv.lastIndexOf('--');
      const wrapper = plan.argv.slice(dashDash + 1);
      expect(wrapper[0]).toBe('/usr/bin/sh');
      const marker = join(artifactDir, ROUND_START_MARKER);
      // The wrapper's readiness path is a sandbox tmpfs path; running the
      // wrapper on the host for this unit check must not see a stale one.
      try {
        unlinkSync('/tmp/verify-proxy-ready');
      } catch {
        // Absent is the expected state.
      }
      const res = spawnSync(
        wrapper[0],
        [...wrapper.slice(1, 3), marker, '/usr/bin/true'],
        {
          encoding: 'utf8',
          timeout: 30000,
        },
      );
      expect(res.status).toBe(127);
      expect(existsSync(marker)).toBe(false);
    });

    it.each([
      ['prefixed', '/compatible-mode/v1'],
      ['bare', ''],
    ])(
      'R6 (%s upstream): a plain HTTP client using only OPENAI_BASE_URL and OPENAI_API_KEY reaches the host proxy through the in-sandbox bridge',
      async (_shape, upstreamPath) => {
        const root = makeTempDir('vbw-r6-');
        const ctxDir = join(root, 'ctx');
        const prClone = join(root, 'pr-clone');
        const headOid = initGitPrClone(prClone);
        const artifactDir = join(prClone, 'tmp', 'pr18900-verify-r6');
        mkdirSync(ctxDir, { recursive: true });
        mkdirSync(artifactDir, { recursive: true });
        const ctx = writeHostContext(ctxDir, { headRefOid: headOid });
        seedPassingArtifacts(artifactDir, headOid);

        let upstreamAuth = null;
        const upstream = createHttpServer((req, res) => {
          upstreamAuth = req.headers.authorization ?? null;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, via: 'r6-bridge' }));
        });
        await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
        const port = upstream.address().port;
        cleanups.push(() => upstream.close());
        const keyFile = join(root, 'model-key.txt');
        writeFileSync(keyFile, 'sk-r6-host-secret\n', { mode: 0o600 });
        const { toolchainBinds, nodeCmd } = nodeToolchainForHost();

        // No socketPath and no QWEN_VERIFY_PROXY_TOKEN anywhere: the shipped
        // provider reads only OPENAI_BASE_URL and OPENAI_API_KEY, so a round
        // that wires anything else is certified for a client that cannot dial.
        const script = `
        const http = require('node:http');
        const base = process.env.OPENAI_BASE_URL;
        const key = process.env.OPENAI_API_KEY;
        if (!base || !key) { console.log(JSON.stringify({ error: 'missing-client-env', base: Boolean(base), key: Boolean(key) })); process.exit(0); }
        const req = http.request(base + '/chat/completions', {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + key,
            'content-type': 'application/json',
          },
        }, (res) => {
          let b = '';
          res.on('data', (c) => (b += c));
          res.on('end', () => console.log(JSON.stringify({ base, status: res.statusCode, body: JSON.parse(b) })));
        });
        req.on('error', (e) => console.log(JSON.stringify({ base, error: e.code })));
        req.end('{}');
      `;
        const out = await runBwrapRound({
          contextPath: ctx.path,
          contextSha256: ctx.sha256,
          launcherDir: join(root, 'launcher'),
          artifactDir,
          prCloneDir: prClone,
          toolchainBinds,
          proxyOptions: {
            // A prefixed upstream, not the one prefix a hardcoded guest path
            // would happen to match: the proxy relays exactly its own base path.
            upstreamBaseUrl: `http://127.0.0.1:${port}${upstreamPath}`,
            apiKey: 'sk-r6-upstream',
            keyFilePath: keyFile,
          },
          command: [nodeCmd, '-e', script],
        });
        expect(out.errors).toEqual([]);
        expect(out.ok).toBe(true);
        const seen = JSON.parse(out.stdout.trim());
        expect(seen.base).toBe(
          `http://127.0.0.1:${PROXY_BRIDGE_PORT}${upstreamPath}`,
        );
        expect(seen.status).toBe(200);
        expect(seen.body).toEqual({ ok: true, via: 'r6-bridge' });
        // The host proxy, not the sandbox, injected the real upstream key.
        expect(upstreamAuth).toBe('Bearer sk-r6-upstream');
        expect(out.stdout).not.toContain('sk-r6-host-secret');
        expect(out.plan.policySummary.proxyBridgePort).toBe(PROXY_BRIDGE_PORT);
      },
    );

    it('N1 positive control: an env shebang whose target IS bound runs and is certified', () => {
      const root = makeTempDir('vbw-n1-ok-');
      const ctxDir = join(root, 'ctx');
      const prClone = join(root, 'pr-clone');
      const headOid = initGitPrClone(prClone);
      const artifactDir = join(prClone, 'tmp', 'pr18900-verify-n1ok');
      mkdirSync(ctxDir, { recursive: true });
      mkdirSync(artifactDir, { recursive: true });
      const ctx = writeHostContext(ctxDir, { headRefOid: headOid });
      seedPassingArtifacts(artifactDir, headOid);
      const script = join(artifactDir, 'env-node-ok.sh');
      writeFileSync(
        script,
        '#!/usr/bin/env node\nconsole.log("env-node-ran");\n',
      );
      chmodSync(script, 0o755);
      const { toolchainBinds } = nodeToolchainForHost();
      const res = spawnSync(
        process.execPath,
        [
          BWRAP_SCRIPT,
          'run',
          '--context',
          ctx.path,
          '--context-sha256',
          ctx.sha256,
          '--launcher-dir',
          join(root, 'launcher'),
          '--artifact-dir',
          artifactDir,
          '--pr-clone',
          prClone,
          ...toolchainBinds.flatMap((tc) => [
            '--toolchain',
            `${tc.hostPath}:${tc.name}`,
          ]),
          '--',
          '/work/tmp/pr18900-verify-n1ok/env-node-ok.sh',
        ],
        { encoding: 'utf8', timeout: 60000 },
      );
      const parsed = JSON.parse(res.stdout);
      expect(parsed.errors).toEqual([]);
      expect(parsed.ok).toBe(true);
      // The script body really executed, not just the interpreter resolving.
      expect(parsed.stdout).toContain('env-node-ran');
      expect(existsSync(join(artifactDir, 'boundary.json'))).toBe(true);
    });

    it('R1 adversarial: command argv is never re-parsed by the wrapper shell, and a directory-shaped marker is not evidence', () => {
      for (const [label, cmd, pre, shouldCertify] of [
        ['meta', ['/usr/bin/sh', '-c', 'echo INJECT; exit 0'], null, true],
        [
          'quote',
          ['/usr/bin/echo', 'a; touch /tmp/pwned-adv #$(id)'],
          null,
          true,
        ],
        ['dir-marker', ['/nonexistent-adv-xyz'], 'dir', false],
      ]) {
        const root = makeTempDir('vbw-adv-');
        const ctxDir = join(root, 'ctx');
        const prClone = join(root, 'pr-clone');
        const headOid = initGitPrClone(prClone);
        const artifactDir = join(prClone, 'tmp', 'pr18900-verify-adv');
        mkdirSync(ctxDir, { recursive: true });
        mkdirSync(artifactDir, { recursive: true });
        const ctx = writeHostContext(ctxDir, { headRefOid: headOid });
        seedPassingArtifacts(artifactDir, headOid);
        if (pre === 'dir') mkdirSync(join(artifactDir, ROUND_START_MARKER));
        const res = spawnSync(
          process.execPath,
          [
            BWRAP_SCRIPT,
            'run',
            '--context',
            ctx.path,
            '--context-sha256',
            ctx.sha256,
            '--launcher-dir',
            join(root, 'launcher'),
            '--artifact-dir',
            artifactDir,
            '--pr-clone',
            prClone,
            '--',
            ...cmd,
          ],
          { encoding: 'utf8', timeout: 60000 },
        );
        let parsed = {};
        try {
          parsed = JSON.parse(res.stdout);
        } catch {
          parsed = { parseError: true };
        }
        const boundary = existsSync(join(artifactDir, 'boundary.json'));
        expect(parsed.ok, label).toBe(shouldCertify);
        expect(boundary, label).toBe(shouldCertify);
        if (label === 'quote') {
          // The metacharacters must reach echo as literal text: the wrapper
          // passes argv positionally and never re-parses it.
          expect(parsed.stdout, label).toContain('a; touch /tmp/pwned-adv');
          expect(existsSync('/tmp/pwned-adv'), label).toBe(false);
        }
        if (label === 'meta') {
          expect(parsed.stdout.trim(), label).toBe('INJECT');
        }
      }
    });

    it('R2/R3/R4/R5: refuses a key under a sandbox mount source, credential-shaped ignored files and a dirty tree; injects the validated context read-only', async () => {
      const root = makeTempDir('vbw-r2345-');
      const ctxDir = join(root, 'ctx');
      const prClone = join(root, 'pr-clone');
      const headOid = initGitPrClone(prClone);
      const artifactDir = join(root, 'art');
      mkdirSync(ctxDir, { recursive: true });
      mkdirSync(artifactDir, { recursive: true });
      const ctx = writeHostContext(ctxDir, { headRefOid: headOid });
      seedPassingArtifacts(artifactDir, headOid);
      const base = {
        contextPath: ctx.path,
        contextSha256: ctx.sha256,
        artifactDir,
        prCloneDir: prClone,
        command: ['/usr/bin/true'],
      };

      // R2: the plan really binds system roots, and the enumeration the key
      // check uses must cover them. A 0600 key cannot be created under /usr as
      // an unprivileged user, so the refusal itself is pinned at the helper.
      const plan = buildBwrapLaunchPlan({
        runId: 'r2-roots',
        prCloneDir: prClone,
        artifactDir,
        command: ['/usr/bin/true'],
        prlimitPath: '/usr/bin/prlimit',
      });
      const roots = bindSourceRoots(plan.argv);
      expect(roots).toContain('/usr');
      expect(roots.length).toBeGreaterThan(1);

      // R3: a credential-shaped gitignored file in the mounted workspace. The
      // ignore rule is committed first so the credential itself stays ignored
      // and untracked — exactly what the clean-tree check cannot see.
      writeFileSync(join(prClone, '.gitignore'), 'secret.env\n');
      commitFixtureTree(prClone, 'ignore rule');
      writeFileSync(join(prClone, 'secret.env'), 'sk-live-host-secret\n');
      const credCtx = writeHostContext(ctxDir, {
        headRefOid: spawnSync('git', ['-C', prClone, 'rev-parse', 'HEAD'], {
          encoding: 'utf8',
        }).stdout.trim(),
      });
      const credOut = await runBwrapRound({
        ...base,
        contextPath: credCtx.path,
        contextSha256: credCtx.sha256,
        launcherDir: join(root, 'l-cred'),
      });
      expect(credOut.ok).toBe(false);
      expect(credOut.errors.join('\n')).toMatch(/credential-shaped ignored/);
      unlinkSync(join(prClone, 'secret.env'));
      unlinkSync(join(prClone, '.gitignore'));
      commitFixtureTree(prClone, 'remove credential fixture');

      // R4: a tracked-file edit after prepare keeps HEAD but changes the code.
      const cleanHead = spawnSync('git', ['-C', prClone, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
      }).stdout.trim();
      const cleanCtx = writeHostContext(ctxDir, { headRefOid: cleanHead });
      writeFileSync(join(prClone, 'tracked.txt'), 'original\n');
      commitFixtureTree(prClone, 'tracked file');
      const trackedHead = spawnSync(
        'git',
        ['-C', prClone, 'rev-parse', 'HEAD'],
        { encoding: 'utf8' },
      ).stdout.trim();
      const trackedCtx = writeHostContext(ctxDir, { headRefOid: trackedHead });
      writeFileSync(join(prClone, 'tracked.txt'), 'tampered after prepare\n');
      const dirtyOut = await runBwrapRound({
        ...base,
        contextPath: trackedCtx.path,
        contextSha256: trackedCtx.sha256,
        launcherDir: join(root, 'l-dirty'),
      });
      expect(dirtyOut.ok).toBe(false);
      expect(dirtyOut.errors.join('\n')).toMatch(
        /uncommitted changes at launch/,
      );
      expect(dirtyOut.boundaryPath).toBeNull();

      // The same edit, hidden behind each index bit that makes git status
      // trust the index over the worktree. HEAD is unchanged in both.
      for (const flag of ['assume-unchanged', 'skip-worktree']) {
        spawnSync(
          'git',
          ['-C', prClone, 'update-index', `--${flag}`, 'tracked.txt'],
          {
            encoding: 'utf8',
          },
        );
        const hiddenOut = await runBwrapRound({
          ...base,
          contextPath: trackedCtx.path,
          contextSha256: trackedCtx.sha256,
          launcherDir: join(root, `l-hidden-${flag}`),
        });
        expect(hiddenOut.ok, flag).toBe(false);
        expect(hiddenOut.errors.join('\n'), flag).toMatch(
          /hide their worktree state at launch/,
        );
        expect(hiddenOut.boundaryPath, flag).toBeNull();
        spawnSync(
          'git',
          ['-C', prClone, 'update-index', `--no-${flag}`, 'tracked.txt'],
          {
            encoding: 'utf8',
          },
        );
      }
      spawnSync('git', ['-C', prClone, 'checkout', '--', 'tracked.txt'], {
        encoding: 'utf8',
      });

      // R9-2: the checkout is bind-mounted read-write, so a round can write
      // .git/config. The launch clean-tree re-check must carry the same
      // hardening as its neighbours, or ls-files refreshes the index and runs
      // core.fsmonitor as the invoking user, outside the sandbox.
      const fsSentinel = join(root, 'fsmonitor-ran');
      const fsHook = join(root, 'fsmonitor-hook.sh');
      writeFileSync(fsHook, `#!/bin/sh\n: > "${fsSentinel}"\nprintf '\\0'\n`);
      chmodSync(fsHook, 0o755);
      spawnSync('git', ['-C', prClone, 'config', 'core.fsmonitor', fsHook], {
        encoding: 'utf8',
      });
      const fsOut = await runBwrapRound({
        ...base,
        contextPath: trackedCtx.path,
        contextSha256: trackedCtx.sha256,
        launcherDir: join(root, 'l-fsmonitor'),
      });
      expect(existsSync(fsSentinel)).toBe(false);
      spawnSync('git', ['-C', prClone, 'config', '--unset', 'core.fsmonitor'], {
        encoding: 'utf8',
      });
      rmSync(fsHook, { force: true });
      expect(fsOut.ok).toBe(true);

      // R5 + 7449917662 #2 & #3 + 7453669994 #1: the sandboxed command reads
      // the immutable verified context at the fixed guest path AND the embedded
      // reviewState delivered read-only at `/review-threads.json` via
      // --ro-bind-data (zero extra host sibling file).
      const embeddedCtx = writeHostContext(ctxDir, {
        headRefOid: JSON.parse(readFileSync(trackedCtx.path, 'utf8'))
          .headRefOid,
        reviewState: {
          threads: [
            { id: 'PRRT_known_blocker', body: 'live-bwrap-thread-witness' },
          ],
        },
      });
      const okOut = await runBwrapRound({
        ...base,
        contextPath: embeddedCtx.path,
        contextSha256: embeddedCtx.sha256,
        launcherDir: join(root, 'l-ctx'),
        command: [
          '/usr/bin/sh',
          '-c',
          'test -n "$QWEN_VERIFY_CONTEXT" && echo "$QWEN_VERIFY_CONTEXT" && cat "$QWEN_VERIFY_CONTEXT" && rt="$(dirname "$QWEN_VERIFY_CONTEXT")/review-threads.json" && cat "$rt" && (touch "$QWEN_VERIFY_CONTEXT" 2>/dev/null && echo WRITABLE || echo READONLY) && (touch "$rt" 2>/dev/null && echo RT_WRITABLE || echo RT_READONLY)',
        ],
      });
      expect(okOut.errors).toEqual([]);
      expect(okOut.ok).toBe(true);
      expect(okOut.plan.policySummary.contextMounted).toBe(true);
      expect(okOut.plan.policySummary.reviewThreadsMounted).toBe(true);
      expect(okOut.stdout).toContain(GUEST_CONTEXT_PATH);
      expect(okOut.stdout).toContain('"headRefOid"');
      expect(okOut.stdout).toContain('live-bwrap-thread-witness');
      expect(okOut.stdout).toContain('READONLY');
      expect(okOut.stdout.trim().endsWith('RT_READONLY')).toBe(true);
      expect(GUEST_REVIEW_THREADS_PATH).toBe('/review-threads.json');
      expect(cleanCtx.sha256).toMatch(/^[0-9a-f]{64}$/);

      // R11-1 + 7449917662 #1 live bwrap witnesses: a committed UTF-8 BOM
      // shebang and an ELF binary with a missing dynamic loader must NOT be
      // certified (`ok: false`, no boundary.json) inside real bwrap.
      const bomPath = join(prClone, 'bom-live.sh');
      writeFileSync(
        bomPath,
        Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          Buffer.from('#!/usr/bin/env python3\nprint("BOM_LIVE_RAN")\n'),
        ]),
      );
      chmodSync(bomPath, 0o755);
      const elfPath = join(prClone, 'broken-elf-live');
      const hostTrue = readFileSync('/usr/bin/true');
      const ldNeedle = ['/lib64/ld-linux', '/lib/ld-linux'].find((s) =>
        hostTrue.includes(Buffer.from(s)),
      );
      if (ldNeedle) {
        const ldIdx = hostTrue.indexOf(Buffer.from(ldNeedle));
        const patched = Buffer.from(hostTrue);
        Buffer.from('/no00/ld-broken'.slice(0, ldNeedle.length)).copy(
          patched,
          ldIdx,
        );
        writeFileSync(elfPath, patched);
        chmodSync(elfPath, 0o755);
      }
      const headExec = commitFixtureTree(prClone, 'live bom + broken elf');
      const execCtx = writeHostContext(ctxDir, { headRefOid: headExec });
      const artBom = join(root, 'art-bom');
      mkdirSync(artBom, { recursive: true });
      seedPassingArtifacts(artBom, headExec);
      const bomOut = await runBwrapRound({
        ...base,
        artifactDir: artBom,
        contextPath: execCtx.path,
        contextSha256: execCtx.sha256,
        launcherDir: join(root, 'l-bom'),
        command: ['/work/bom-live.sh'],
      });
      expect(bomOut.ok).toBe(false);
      expect(existsSync(join(artBom, 'boundary.json'))).toBe(false);
      if (ldNeedle) {
        const artElf = join(root, 'art-elf');
        mkdirSync(artElf, { recursive: true });
        seedPassingArtifacts(artElf, headExec);
        const elfOut = await runBwrapRound({
          ...base,
          artifactDir: artElf,
          contextPath: execCtx.path,
          contextSha256: execCtx.sha256,
          launcherDir: join(root, 'l-elf'),
          command: ['/work/broken-elf-live'],
        });
        expect(elfOut.ok).toBe(false);
        expect(existsSync(join(artElf, 'boundary.json'))).toBe(false);
      }
    });

    it('runs end-to-end through the real CLI `run --run-checker` entry point', async () => {
      const root = makeTempDir('vbw-cli-');
      const ctxDir = join(root, 'ctx');
      const launcherDir = join(root, 'launcher');
      const prClone = join(root, 'pr-clone');
      const headOid = initGitPrClone(prClone);
      const artifactDir = join(
        prClone,
        'tmp',
        'pr18900-verify-20261201-120002',
      );
      mkdirSync(ctxDir, { recursive: true });
      mkdirSync(artifactDir, { recursive: true });

      const ctx = writePublishableHostContext(ctxDir, { headRefOid: headOid });
      seedPassingArtifacts(artifactDir, headOid);

      const res = spawnSync(
        process.execPath,
        [
          BWRAP_SCRIPT,
          'run',
          '--context',
          ctx.path,
          '--context-sha256',
          ctx.sha256,
          '--launcher-dir',
          launcherDir,
          '--artifact-dir',
          artifactDir,
          '--pr-clone',
          prClone,
          '--run-checker',
          '--',
          '/usr/bin/true',
        ],
        { encoding: 'utf8', timeout: 30000 },
      );

      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.ok).toBe(true);
      expect(parsed.checkerExitCode).toBe(0);
      expect(existsSync(join(artifactDir, 'boundary.json'))).toBe(true);

      // `--help` after `--` belongs to the sandboxed command, not the launcher.
      // Use `/usr/bin/sh -c` rather than `/usr/bin/printf` directly so Rust
      // uutils-coreutils `printf` (Ubuntu 25.10+ runners) does not intercept
      // `--help` as its own option.
      const helpCmdLauncher = join(root, 'launcher-help-arg');
      const helpRes = spawnSync(
        process.execPath,
        [
          BWRAP_SCRIPT,
          'run',
          '--context',
          ctx.path,
          '--context-sha256',
          ctx.sha256,
          '--launcher-dir',
          helpCmdLauncher,
          '--artifact-dir',
          artifactDir,
          '--pr-clone',
          prClone,
          '--',
          '/usr/bin/sh',
          '-c',
          'printf "arg=%s\\n" "$1"',
          '_',
          '--help',
        ],
        { encoding: 'utf8', timeout: 30000 },
      );
      expect(helpRes.status).toBe(0);
      const helpParsed = JSON.parse(helpRes.stdout);
      expect(helpParsed.ok).toBe(true);
      expect(helpParsed.stdout.trim()).toBe('arg=--help');

      // 7451106772 #3 + 7453452807 #4: even when the caller puts `--context`
      // directly at `<launcherDir>/context.json` and overwrites it mid-round,
      // `--run-checker` succeeds because runBwrapRound freezes a per-runId copy
      // (`context-<runId>.json`).
      const freezeLauncher = join(root, 'launcher-frozen-ctx');
      mkdirSync(freezeLauncher, { recursive: true });
      const originalCtxBytes = readFileSync(ctx.path, 'utf8');
      const liveCollideCtxPath = join(freezeLauncher, 'context.json');
      writeFileSync(liveCollideCtxPath, originalCtxBytes);
      const refreshedCtxBytes = JSON.stringify({
        ...JSON.parse(originalCtxBytes),
        title: 'REFRESHED-MID-ROUND',
      });
      expect(refreshedCtxBytes).not.toBe(originalCtxBytes);
      const freezePromise = runBwrapRound({
        contextPath: liveCollideCtxPath,
        contextSha256: ctx.sha256,
        artifactDir,
        prCloneDir: prClone,
        launcherDir: freezeLauncher,
        runChecker: true,
        command: [
          '/usr/bin/sh',
          '-c',
          'sleep 0.25 && cat "$QWEN_VERIFY_CONTEXT"',
        ],
      });
      await new Promise((r) => setTimeout(r, 80));
      writeFileSync(liveCollideCtxPath, refreshedCtxBytes);
      const freezeOut = await freezePromise;
      expect(freezeOut.errors).toEqual([]);
      expect(freezeOut.ok).toBe(true);
      expect(freezeOut.checkerExitCode).toBe(0);
      expect(freezeOut.stdout).not.toContain('REFRESHED-MID-ROUND');
      expect(
        readFileSync(
          join(freezeLauncher, `context-${freezeOut.runId}.json`),
          'utf8',
        ),
      ).toBe(originalCtxBytes);
    });

    it('fails closed on hardware-isolated/external PRs, tampered context digest, timeouts, and forged mode:bwrap without host execution-record', async () => {
      const root = makeTempDir('vbw-fail-');
      const ctxDir = join(root, 'ctx');
      const prClone = join(root, 'pr-clone');
      const headOid = initGitPrClone(prClone);
      const artifactDir = join(
        prClone,
        'tmp',
        'pr18900-verify-20261201-120003',
      );
      mkdirSync(ctxDir, { recursive: true });
      mkdirSync(artifactDir, { recursive: true });
      seedPassingArtifacts(artifactDir, headOid);

      // 1. Hardware-isolated / external PR must be refused before launching bwrap.
      const extCtx = writeHostContext(ctxDir, {
        headRefOid: headOid,
        trustClassification: {
          prTrust: 'external',
          executionClass: 'hardware-isolated',
          escalationReasons: ['external-or-fork-pr'],
          headRefOid: headOid,
        },
      });
      const extOut = await runBwrapRound({
        contextPath: extCtx.path,
        contextSha256: extCtx.sha256,
        launcherDir: join(root, 'launcher-ext'),
        artifactDir,
        prCloneDir: prClone,
        command: ['/usr/bin/true'],
      });
      expect(extOut.ok).toBe(false);
      expect(extOut.errors.join('\n')).toMatch(
        /requires executionClass=hardware-isolated/,
      );
      expect(existsSync(join(artifactDir, 'boundary.json'))).toBe(false);

      // 2. Tampered contextSha256 refused before launching bwrap.
      const okCtx = writeHostContext(ctxDir, { headRefOid: headOid });
      const badShaOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: '0'.repeat(64),
        launcherDir: join(root, 'launcher-sha'),
        artifactDir,
        prCloneDir: prClone,
        command: ['/usr/bin/true'],
      });
      expect(badShaOut.ok).toBe(false);
      expect(badShaOut.errors.join('\n')).toMatch(/sha256 mismatch/);

      // 3. Timeout kills process group cleanly and refuses to emit boundary.json.
      const toLauncher = join(root, 'launcher-timeout');
      const toOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: toLauncher,
        artifactDir,
        prCloneDir: prClone,
        timeoutSec: 1,
        command: ['/usr/bin/sleep', '30'],
      });
      expect(toOut.ok).toBe(false);
      expect(toOut.timedOut).toBe(true);
      expect(toOut.boundaryPath).toBeNull();
      expect(existsSync(join(artifactDir, 'boundary.json'))).toBe(false);
      const toRec = JSON.parse(
        readFileSync(join(toLauncher, 'execution-record.json'), 'utf8'),
      );
      expect(toRec.outputStatus).toBe('timeout');
      expect(toRec.workerExitEvidence).toBe('absent');

      // 4. Guest-planted boundary.json (mode: "bwrap") without host --execution-record is refused by verify-pr-check.
      writeFileSync(
        join(artifactDir, 'boundary.json'),
        `${JSON.stringify({
          mode: 'bwrap',
          backend: 'bwrap',
          executionClass: 'trusted-shared-kernel',
          prTrust: 'collaborator',
          runId: 'bw-forged',
          headRefOid: headOid,
          writtenAfterTeardown: true,
        })}\n`,
      );
      const forgedCheck = spawnSync(
        process.execPath,
        [
          CHECK_SCRIPT,
          '--context',
          okCtx.path,
          '--context-sha256',
          okCtx.sha256,
          artifactDir,
        ],
        { encoding: 'utf8' },
      );
      expect(forgedCheck.status).toBe(1);
      expect(forgedCheck.stdout).toMatch(
        /boundary\.json mode bwrap requires a host-held --execution-record/,
      );

      // Direct unit check on checkExecutionRecord + checkBoundary contract too.
      expect(
        checkBoundary(JSON.stringify({ mode: 'bwrap', backend: 'bwrap' }), null)
          .errors[0],
      ).toMatch(/requires a host-held --execution-record/);
      expect(
        checkExecutionRecord(JSON.stringify(toRec), {
          expectedHead: headOid,
          coordinates: {
            owner: 'QwenLM',
            repo: 'qwen-code',
            number: 18900,
          },
        }).errors.join('\n'),
      ).toMatch(/outputStatus must be "complete"/);
    });

    it('adversarial hardening: blocks intermediate/dangling symlink escape, SIGTERM-ignoring timeout children, >4 MiB stdout truncation, requireSeccomp=false, and supports standalone artifactDir + RO trusted-scripts', async () => {
      const root = makeTempDir('vbw-adv-');
      const ctxDir = join(root, 'ctx');
      const prClone = join(root, 'clone');
      const outside = join(root, 'outside');
      const trustedDir = join(root, 'trusted');
      const standaloneArt = join(root, 'standalone-artifacts');
      mkdirSync(ctxDir, { recursive: true });
      let headOid = initGitPrClone(prClone);
      mkdirSync(join(outside, 'nested'), { recursive: true });
      mkdirSync(trustedDir, { recursive: true });
      mkdirSync(standaloneArt, { recursive: true });
      writeFileSync(join(trustedDir, 'marker.txt'), 'trusted\n');

      // Hostile symlinks are committed up front so every sub-case runs on a
      // clean tree: the launcher refuses a checkout that diverges from the
      // recorded head, and a committed symlink is the stronger attack anyway.
      symlinkSync(outside, join(prClone, 'tmp'));
      symlinkSync(join(root, 'does-not-exist'), join(prClone, 'dangling'));
      headOid = commitFixtureTree(prClone, 'hostile symlink fixtures');

      const okCtx = writePublishableHostContext(ctxDir, {
        headRefOid: headOid,
      });
      seedPassingArtifacts(standaloneArt, headOid);

      // 1. #A1 intermediate symlink (<clone>/tmp -> <outside>) refused before mkdirSync.
      const symEscape = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: join(root, 'l-sym'),
        artifactDir: join(prClone, 'tmp', 'nested', 'new-round'),
        prCloneDir: prClone,
        command: ['/usr/bin/true'],
      });
      expect(symEscape.ok).toBe(false);
      expect(symEscape.errors.join('\n')).toMatch(/symbolic link/);
      expect(existsSync(join(outside, 'nested', 'new-round'))).toBe(false);

      // 2. Dangling symlink at artifactDir parent also refused.
      const dangEscape = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: join(root, 'l-dang'),
        artifactDir: join(prClone, 'dangling', 'round'),
        prCloneDir: prClone,
        command: ['/usr/bin/true'],
      });
      expect(dangEscape.ok).toBe(false);
      expect(dangEscape.errors.join('\n')).toMatch(/symbolic link/);

      // R5-9: post-round artifact drift removes any sandbox-authored boundary.json.
      const driftArt = join(prClone, 'drift-round');
      mkdirSync(driftArt, { recursive: true });
      const driftGuestArt = '/work/drift-round';
      const driftOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: join(root, 'l-drift'),
        artifactDir: driftArt,
        prCloneDir: prClone,
        command: [
          '/usr/bin/sh',
          '-c',
          `echo '{"mode":"container"}' > ${driftGuestArt}/boundary.json && mv ${driftGuestArt} ${driftGuestArt}-real && ln -s drift-round-real ${driftGuestArt}`,
        ],
      });
      expect(driftOut.ok).toBe(false);
      expect(driftOut.boundaryPath).toBeNull();
      expect(existsSync(join(driftArt, 'boundary.json'))).toBe(false);

      // R6-2: artifact-dir symlink pointing OUTSIDE approved roots must NOT
      // cause cleanup to delete a host file through the symlink.
      const hostVictimDir = join(root, 'host-victim-r6');
      mkdirSync(hostVictimDir, { recursive: true });
      writeFileSync(
        join(hostVictimDir, 'boundary.json'),
        '{"mode":"container"}\n',
      );
      const escapeArt = join(prClone, 'escape-round');
      mkdirSync(escapeArt, { recursive: true });
      const escapeOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: join(root, 'l-escape-r6'),
        artifactDir: escapeArt,
        prCloneDir: prClone,
        command: [
          '/usr/bin/sh',
          '-c',
          `rm -rf /work/escape-round && ln -s ${JSON.stringify(hostVictimDir)} /work/escape-round`,
        ],
      });
      expect(escapeOut.ok).toBe(false);
      // The host victim's boundary.json must survive (cleanup refused to
      // follow the symlink into an unapproved directory).
      expect(existsSync(join(hostVictimDir, 'boundary.json'))).toBe(true);

      // R6-2 (fix-induced): INTERMEDIATE symlink component — lstat follows
      // intermediate dirs, so a swapped parent lets cleanup escape.
      const hostVictim2 = join(root, 'host-victim-intermediate');
      mkdirSync(join(hostVictim2, 'round'), { recursive: true });
      writeFileSync(
        join(hostVictim2, 'round', 'boundary.json'),
        '{"mode":"container"}\n',
      );
      const interArt = join(prClone, 'inter-parent', 'round');
      mkdirSync(interArt, { recursive: true });
      const interOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: join(root, 'l-inter-r6'),
        artifactDir: interArt,
        prCloneDir: prClone,
        command: [
          '/usr/bin/sh',
          '-c',
          `rm -rf /work/inter-parent && ln -s ${JSON.stringify(hostVictim2)} /work/inter-parent`,
        ],
      });
      expect(interOut.ok).toBe(false);
      // Host victim's boundary.json must survive (realpath resolves the
      // intermediate symlink and rejects it as outside approved roots).
      expect(existsSync(join(hostVictim2, 'round', 'boundary.json'))).toBe(
        true,
      );

      // 3. requireSeccomp=false is refused fail-closed in runBwrapRound.
      const noSec = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: join(root, 'l-nosec'),
        artifactDir: standaloneArt,
        prCloneDir: prClone,
        requireSeccomp: false,
        command: ['/usr/bin/true'],
      });
      expect(noSec.ok).toBe(false);
      expect(noSec.errors.join('\n')).toMatch(/requireSeccomp=false/);

      // 4. Standalone artifactDir outside prCloneDir + RO /trusted-scripts works end-to-end with runChecker=true.
      // The drift/escape sub-cases left their own directories in the checkout;
      // commit them so this successful round runs on a clean tree, and re-seed
      // the standalone artifacts against the new head.
      headOid = commitFixtureTree(prClone, 'drift and escape fixtures');
      Object.assign(
        okCtx,
        writePublishableHostContext(ctxDir, { headRefOid: headOid }),
      );
      seedPassingArtifacts(standaloneArt, headOid);
      const { toolchainBinds, nodeCmd } = nodeToolchainForHost();
      const standOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: join(root, 'l-standalone'),
        artifactDir: standaloneArt,
        prCloneDir: prClone,
        trustedScriptsDir: trustedDir,
        toolchainBinds,
        runChecker: true,
        command: [
          nodeCmd,
          '-e',
          `
          const fs = require('node:fs');
          let roErr = null;
          try { fs.writeFileSync('/trusted-scripts/pwn', 'x'); } catch (e) { roErr = e.code; }
          fs.writeFileSync('/artifacts/from-bwrap.txt', 'ok');
          console.log(JSON.stringify({ roErr, trusted: fs.readFileSync('/trusted-scripts/marker.txt', 'utf8').trim() }));
          `,
        ],
      });
      expect(standOut.errors).toEqual([]);
      expect(standOut.ok).toBe(true);
      expect(standOut.checkerExitCode).toBe(0);
      expect(JSON.parse(standOut.stdout.trim())).toEqual({
        roErr: 'EROFS',
        trusted: 'trusted',
      });
      expect(readFileSync(join(standaloneArt, 'from-bwrap.txt'), 'utf8')).toBe(
        'ok',
      );

      // 5. >4 MiB stdout triggers outputTruncated=true and refuses boundary.json.
      const truncArt = join(root, 'trunc-art');
      mkdirSync(truncArt, { recursive: true });
      const truncLauncher = join(root, 'l-trunc');
      const truncOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: truncLauncher,
        artifactDir: truncArt,
        prCloneDir: prClone,
        toolchainBinds,
        command: [
          nodeCmd,
          '-e',
          'process.stdout.write(Buffer.alloc(4.5 * 1024 * 1024, 65));',
        ],
      });
      expect(truncOut.ok).toBe(false);
      expect(truncOut.outputTruncated).toBe(true);
      expect(truncOut.boundaryPath).toBeNull();
      expect(existsSync(join(truncArt, 'boundary.json'))).toBe(false);
      expect(
        JSON.parse(
          readFileSync(join(truncLauncher, 'execution-record.json'), 'utf8'),
        ).outputStatus,
      ).toBe('truncated');

      // 6. SIGTERM-ignoring grandchild + timeout kills process group cleanly via SIGKILL.
      const termArt = join(root, 'term-art');
      mkdirSync(termArt, { recursive: true });
      const termLauncher = join(root, 'l-term');
      const termOut = await runBwrapRound({
        contextPath: okCtx.path,
        contextSha256: okCtx.sha256,
        launcherDir: termLauncher,
        artifactDir: termArt,
        prCloneDir: prClone,
        timeoutSec: 1,
        command: [
          '/usr/bin/sh',
          '-c',
          'trap "" TERM; /usr/bin/sleep 60 & wait',
        ],
      });
      expect(termOut.ok).toBe(false);
      expect(termOut.timedOut).toBe(true);
      expect(termOut.boundaryPath).toBeNull();
      expect(
        JSON.parse(
          readFileSync(join(termLauncher, 'execution-record.json'), 'utf8'),
        ).workerExitEvidence,
      ).toBe('absent');

      // 7. R1-4: nonzero command exit (e.g. failing tests exiting 7) still certifies boundary.json and passes --run-checker.
      const nzClone = join(root, 'nz-clone');
      const nzHead = initGitPrClone(nzClone);
      const nzArt = join(nzClone, 'tmp', 'pr18900-verify-20261201-120004');
      mkdirSync(nzArt, { recursive: true });
      seedPassingArtifacts(nzArt, nzHead);
      // This clone is independent of prClone, whose fixture commits moved its
      // HEAD, so it needs its own context rather than okCtx.
      const nzCtxDir = join(root, 'nz-ctx');
      mkdirSync(nzCtxDir, { recursive: true });
      const nzCtx = writePublishableHostContext(nzCtxDir, {
        headRefOid: nzHead,
      });
      const nzOut = await runBwrapRound({
        contextPath: nzCtx.path,
        contextSha256: nzCtx.sha256,
        launcherDir: join(root, 'l-nz'),
        artifactDir: nzArt,
        prCloneDir: nzClone,
        runChecker: true,
        command: ['/usr/bin/sh', '-c', 'exit 7'],
      });
      expect(nzOut.errors).toEqual([]);
      expect(nzOut.ok).toBe(true);
      expect(nzOut.exitCode).toBe(7);
      expect(nzOut.checkerExitCode).toBe(0);
      expect(nzOut.boundaryPath).toBe(join(nzArt, 'boundary.json'));
      const nzRec = JSON.parse(readFileSync(nzOut.executionRecordPath, 'utf8'));
      expect(nzRec.outputStatus).toBe('complete');
      expect(nzRec.commandExitCode).toBe(7);

      // 8. R1-5: sandbox command replacing artifactDir inside /work with a symlink to an outside host dir must fail closed and never write boundary.json outside.
      const swapClone = join(root, 'swap-clone');
      const swapHead = initGitPrClone(swapClone);
      const swapArt = join(swapClone, 'tmp', 'pr18900-verify-20261201-120005');
      const hostVictim = join(root, 'host-victim');
      mkdirSync(swapArt, { recursive: true });
      mkdirSync(hostVictim, { recursive: true });
      const swapCtxDir = join(root, 'swap-ctx');
      mkdirSync(swapCtxDir, { recursive: true });
      const swapCtx = writeHostContext(swapCtxDir, { headRefOid: swapHead });
      const swapOut = await runBwrapRound({
        contextPath: swapCtx.path,
        contextSha256: swapCtx.sha256,
        launcherDir: join(root, 'l-swap'),
        artifactDir: swapArt,
        prCloneDir: swapClone,
        command: [
          '/usr/bin/sh',
          '-c',
          `rm -rf /work/tmp/pr18900-verify-20261201-120005 && ln -s ${JSON.stringify(hostVictim)} /work/tmp/pr18900-verify-20261201-120005`,
        ],
      });
      expect(swapOut.ok).toBe(false);
      expect(swapOut.boundaryPath).toBeNull();
      expect(swapOut.errors.join('\n')).toMatch(
        /must be a real directory|symbolic link|changed/,
      );
      expect(existsSync(join(hostVictim, 'boundary.json'))).toBe(false);

      // 9. R1-6: real CLI `run --model-upstream ... --model-key-file ...` bridges UDS proxy end-to-end.
      let cliUpstreamAuth = null;
      const cliUpstream = createHttpServer((req, res) => {
        cliUpstreamAuth = req.headers.authorization ?? null;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, via: 'cli-model-proxy' }));
      });
      await new Promise((r) => cliUpstream.listen(0, '127.0.0.1', r));
      const cliUpPort = cliUpstream.address().port;
      cleanups.push(() => cliUpstream.close());
      const keyFile = join(root, 'model-key.txt');
      writeFileSync(keyFile, 'sk-cli-host-secret\n', { mode: 0o600 });
      const proxyClone = join(root, 'proxy-cli-clone');
      const proxyHead = initGitPrClone(proxyClone);
      const proxyArt = join(
        proxyClone,
        'tmp',
        'pr18900-verify-20261201-120006',
      );
      mkdirSync(proxyArt, { recursive: true });
      seedPassingArtifacts(proxyArt, proxyHead);
      const proxyCtxDir = join(root, 'proxy-ctx');
      mkdirSync(proxyCtxDir, { recursive: true });
      const proxyCtx = writePublishableHostContext(proxyCtxDir, {
        headRefOid: proxyHead,
      });
      const cliProxyArgs = [
        BWRAP_SCRIPT,
        'run',
        '--context',
        proxyCtx.path,
        '--context-sha256',
        proxyCtx.sha256,
        '--launcher-dir',
        join(root, 'l-cli-proxy'),
        '--artifact-dir',
        proxyArt,
        '--pr-clone',
        proxyClone,
        ...toolchainBinds.flatMap((tc) => [
          '--toolchain',
          `${tc.hostPath}:${tc.name}`,
        ]),
        '--model-upstream',
        `http://127.0.0.1:${cliUpPort}/v1`,
        '--model-key-file',
        keyFile,
        '--run-checker',
        '--',
        nodeCmd,
        '-e',
        `
        const http = require('node:http');
        const payload = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
        const req = http.request({
          socketPath: process.env.QWEN_VERIFY_PROXY_SOCKET,
          path: '/v1/chat/completions',
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + process.env.QWEN_VERIFY_PROXY_TOKEN,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
          },
        }, (res) => {
          let b = '';
          res.on('data', (c) => b += c);
          res.on('end', () => {
            console.log(JSON.stringify({ status: res.statusCode, body: JSON.parse(b), guestKeyIsRoundToken: Boolean(process.env.OPENAI_API_KEY) && process.env.OPENAI_API_KEY === process.env.QWEN_VERIFY_PROXY_TOKEN, guestKeyHasHostSecret: (process.env.OPENAI_API_KEY ?? '').includes('sk-cli-host-secret') }));
          });
        });
        req.on('error', (e) => { console.error(e); process.exit(1); });
        req.end(payload);
        `,
      ];
      const cliProxyRes = await new Promise((resolveChild) => {
        import('node:child_process').then(({ spawn }) => {
          const p = spawn(process.execPath, cliProxyArgs, {
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
          p.stdout.on('data', (d) => (stdout += d));
          p.stderr.on('data', (d) => (stderr += d));
          p.once('close', (status) => resolveChild({ status, stdout, stderr }));
        });
      });
      expect(cliProxyRes.status, cliProxyRes.stderr).toBe(0);
      const cliProxyOut = JSON.parse(cliProxyRes.stdout);
      expect(cliProxyOut.ok).toBe(true);
      expect(cliProxyOut.checkerExitCode).toBe(0);
      expect(JSON.parse(cliProxyOut.stdout.trim())).toEqual({
        status: 200,
        body: { ok: true, via: 'cli-model-proxy' },
        guestKeyIsRoundToken: true,
        guestKeyHasHostSecret: false,
      });
      expect(cliUpstreamAuth).toBe('Bearer sk-cli-host-secret');
    });

    it('R16-1 transform half: validates and forwards --fidelity-probe + --fidelity-probe-sha256 through --run-checker', async () => {
      const root = mkdtempSync(join(tmpdir(), 'verify-bwrap-r16-1-'));
      try {
        const cloneDir = join(root, 'pr-clone');
        const artDir = join(root, 'artifacts');
        const hostDir = join(root, 'host');
        mkdirSync(artDir, { recursive: true });
        mkdirSync(hostDir, { recursive: true });
        initGitPrClone(cloneDir);
        writeFileSync(join(cloneDir, 'app.txt'), 'ok\n');
        const head = commitFixtureTree(cloneDir, 'base');
        const ctx = writeHostContext(hostDir, { headRefOid: head });
        const probeText = `${JSON.stringify({ schema: 'verify-pr-fidelity-probe-v1' })}\n`;
        const probePath = join(hostDir, 'probe.json');
        const probeSha = createHash('sha256')
          .update(probeText, 'utf8')
          .digest('hex');
        writeFileSync(probePath, probeText);

        // 1. CLI refuses unpaired --fidelity-probe with exit 2.
        const unpairedCli = spawnSync(
          process.execPath,
          [
            BWRAP_SCRIPT,
            'run',
            '--context',
            ctx.path,
            '--context-sha256',
            ctx.sha256,
            '--launcher-dir',
            join(root, 'l-unpaired'),
            '--artifact-dir',
            artDir,
            '--pr-clone',
            cloneDir,
            '--fidelity-probe',
            probePath,
            '--',
            '/usr/bin/true',
          ],
          { encoding: 'utf8' },
        );
        expect(unpairedCli.status).toBe(2);
        expect(unpairedCli.stderr).toMatch(/must be supplied together/);

        // 2. runBwrapRound refuses digest mismatch.
        const badSha = await runBwrapRound({
          contextPath: ctx.path,
          contextSha256: ctx.sha256,
          launcherDir: join(root, 'l-badsha'),
          artifactDir: artDir,
          prCloneDir: cloneDir,
          fidelityProbePath: probePath,
          fidelityProbeSha256: '0'.repeat(64),
          command: ['/usr/bin/true'],
        });
        expect(badSha.ok).toBe(false);
        expect(badSha.errors.join('\n')).toMatch(
          /fidelityProbePath sha256 mismatch/,
        );

        // 3. runBwrapRound refuses PR-writable probe path inside artifactDir.
        const plantedProbe = join(artDir, 'planted-probe.json');
        writeFileSync(plantedProbe, probeText);
        const planted = await runBwrapRound({
          contextPath: ctx.path,
          contextSha256: ctx.sha256,
          launcherDir: join(root, 'l-planted'),
          artifactDir: artDir,
          prCloneDir: cloneDir,
          fidelityProbePath: plantedProbe,
          fidelityProbeSha256: probeSha,
          command: ['/usr/bin/true'],
        });
        expect(planted.ok).toBe(false);
        expect(planted.errors.join('\n')).toMatch(
          /must live outside prCloneDir and artifactDir/,
        );

        // 4. Positive half (deferred R18): a valid host probe is frozen into
        //    the launcher directory and handed to the checker, so the round
        //    completes with checkerExitCode 0 and byte-identical probe files.
        const okArt = join(root, 'artifacts-ok');
        const okLauncher = join(root, 'l-ok');
        const okHost = join(root, 'host-ok');
        const stubBin = join(root, 'stub-bin');
        mkdirSync(okArt, { recursive: true });
        mkdirSync(okHost, { recursive: true });
        mkdirSync(stubBin, { recursive: true });
        const okCtx = writePublishableHostContext(okHost, { headRefOid: head });
        seedPassingArtifacts(okArt, head);
        const stubPrlimit = join(stubBin, 'prlimit');
        writeFileSync(stubPrlimit, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        const stubBwrap = join(stubBin, 'bwrap');
        writeFileSync(
          stubBwrap,
          `#!/bin/sh
if [ "$1" = "--version" ]; then echo "bubblewrap 0.11.0"; exit 0; fi
case "$*" in
  *"/proc/self/status"*)
    for n in user mnt pid net ipc uts; do printf 'NS:%s=%s:[999999999]\\n' "$n" "$n"; done
    echo "---MOUNTINFO---"
    echo "1 0 0:1 / / rw - tmpfs tmpfs rw"
    echo "---STATUS---"
    printf 'Seccomp:\\t2\\nNoNewPrivs:\\t1\\nCapEff:\\t0000000000000000\\n'
    echo "---NESTED---"
    printf 'RC=1\\nbwrap: Creating new namespace failed: Operation not permitted\\n'
    echo "---PYTHON3---"
    echo "PY3:ok"
    exit 0
    ;;
  *)
    if [ -n "$STUB_MARKER" ]; then : > "$STUB_MARKER"; fi
    exit 0
    ;;
esac
`,
          { mode: 0o755 },
        );
        const forwarded = await runBwrapRound({
          contextPath: okCtx.path,
          contextSha256: okCtx.sha256,
          launcherDir: okLauncher,
          artifactDir: okArt,
          prCloneDir: cloneDir,
          bwrapBin: stubBwrap,
          prlimitBin: stubPrlimit,
          fidelityProbePath: probePath,
          fidelityProbeSha256: probeSha,
          runChecker: true,
          envVars: { STUB_MARKER: join(okArt, ROUND_START_MARKER) },
          command: ['/usr/bin/true'],
        });
        expect(forwarded.errors).toEqual([]);
        expect(forwarded.ok).toBe(true);
        expect(forwarded.checkerExitCode).toBe(0);
        expect(
          readFileSync(
            join(okLauncher, `fidelity-probe-${forwarded.runId}.json`),
            'utf8',
          ),
        ).toBe(probeText);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  },
);
