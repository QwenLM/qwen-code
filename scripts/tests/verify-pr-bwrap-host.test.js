/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildBwrapLaunchPlan,
  buildNestedUsernsSeccompBpf,
  parseBwrapProbeOutput,
  probeBwrapCapabilities,
  runBwrapRound,
} from '../verify-pr-bwrap-host.mjs';
import {
  BWRAP_REQUIRED_NAMESPACES,
  checkBoundary,
  checkExecutionRecord,
} from '../verify-pr-check.mjs';
import { isTokenFileRevoked } from '../verify-pr-model-proxy.mjs';

const BWRAP_SCRIPT = fileURLToPath(
  new URL('../verify-pr-bwrap-host.mjs', import.meta.url),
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

function writeHostContext(dir, overrides = {}) {
  const snapshot = {
    repo: 'QwenLM/qwen-code',
    number: 18900,
    baseRefOid: BASE_OID,
    headRefOid: HEAD_OID,
    trustClassification: {
      prTrust: 'collaborator',
      executionClass: 'trusted-shared-kernel',
      escalationReasons: [],
      headRefOid: HEAD_OID,
    },
    ...overrides,
  };
  const text = `${JSON.stringify(snapshot, null, 2)}\n`;
  const path = join(dir, 'pr.json');
  writeFileSync(path, text, { mode: 0o600 });
  return { path, sha256: sha256Text(text), snapshot };
}

function nodeToolchainForHost() {
  const binDir = dirname(realpathSync(process.execPath));
  if (binDir === '/usr/bin' || binDir === '/usr/local/bin') {
    return { toolchainBinds: [], nodeCmd: process.execPath };
  }
  const prefix = dirname(binDir);
  return {
    toolchainBinds: [{ hostPath: prefix, name: 'node' }],
    nodeCmd: '/opt/node/bin/node',
  };
}

function seedPassingArtifacts(artifactDir) {
  mkdirSync(join(artifactDir, 'evidence'), { recursive: true });
  writeFileSync(
    join(artifactDir, 'context.json'),
    `${JSON.stringify({
      repo: 'QwenLM/qwen-code',
      pr: 18900,
      baseRefOid: BASE_OID,
      headRefOid: HEAD_OID,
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
      `PR #18900 at ${HEAD_OID} — **Verdict: merge-ready** — verified inside bwrap sandbox.`,
      '',
      '## Assertions',
      '',
      '1 passed · 0 failed · 1 total.',
      '',
      '## Methodology',
      '',
      '**Boundary.** Executed inside a host-orchestrated Bubblewrap (`bwrap`) `trusted-shared-kernel` sandbox with minimal tmpfs root and `--unshare-all`.',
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
    const fakeHome = join(root, 'fake-home');
    const fakeTool = join(fakeHome, 'opt', 'node22');
    const fakeSsh = join(fakeHome, '.ssh');
    const fakeConfig = join(fakeHome, '.config');
    const fakeGh = join(fakeConfig, 'gh');
    const fakeQwen = join(fakeHome, '.qwen');
    mkdirSync(join(fakeTool, 'bin'), { recursive: true });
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
      hostHome: fakeHome,
    });

    expect(plan.argv).toContain('--unshare-all');
    const hostnameIdx = plan.argv.indexOf('--hostname');
    expect(hostnameIdx).toBeGreaterThan(-1);
    expect(plan.argv[hostnameIdx + 1]).toBe('verify-bwrap');
    expect(plan.argv).toContain('--die-with-parent');
    expect(plan.argv).toContain('--new-session');
    expect(plan.argv).toContain('--tmpfs');
    expect(plan.argv).toContain('/etc/passwd');
    expect(plan.argv).toContain('/etc/hosts');
    expect(plan.argv).toContain('/etc/nsswitch.conf');
    expect(plan.argv).toContain('--seccomp');
    expect(plan.argv).toContain('/usr/bin/prlimit');
    expect(plan.env.HOME).toBe('/home/verify');
    expect(plan.env.PATH).toContain('/opt/node/bin');
    expect(plan.env.CUSTOM_FLAG).toBe('1');
    expect(plan.artifactGuestPath).toBe(
      '/work/tmp/pr18900-verify-20261201-120000',
    );
    expect(plan.launchPolicyDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(plan.seccompApplied).toBe(true);

    // Refuses mounting /, /home, host $HOME, .ssh, .config, .config/gh, .qwen, /etc, /run.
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
          hostHome: fakeHome,
        }),
      ).toThrow(/sensitive host path/);
    }
    if (existsSync('/etc')) {
      expect(() =>
        buildBwrapLaunchPlan({
          runId: 'bw-unit-etc',
          prCloneDir: prClone,
          artifactDir: artifact,
          toolchainBinds: [{ hostPath: '/etc', name: 'etc' }],
          command: ['/usr/bin/true'],
          hostHome: fakeHome,
        }),
      ).toThrow(/sensitive-system-path:\/etc/);
    }
    if (existsSync('/var')) {
      // #A2 regression: /var is a parent of /var/run and must be refused.
      expect(() =>
        buildBwrapLaunchPlan({
          runId: 'bw-unit-var',
          prCloneDir: prClone,
          artifactDir: artifact,
          toolchainBinds: [{ hostPath: '/var', name: 'var' }],
          command: ['/usr/bin/true'],
          hostHome: fakeHome,
        }),
      ).toThrow(/sensitive-system-path:\/var\/run/);
    }
    expect(() =>
      buildBwrapLaunchPlan({
        runId: 'bw-unit-cwd',
        prCloneDir: prClone,
        artifactDir: artifact,
        workCwd: 'relative/path',
        command: ['/usr/bin/true'],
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
        hostHome: fakeHome,
      }),
    ).toThrow(/invalid environment variable name/);

    // Refuses credential env vars, prefix/suffix/infix secret names, and HOME/QWEN_HOME overrides.
    for (const badEnv of [
      { OPENAI_API_KEY: 'sk-secret' },
      { GH_TOKEN: 'ghp_secret' },
      { CI_BOT_PAT: 'pat-secret' },
      { ACTIONS_RUNTIME_TOKEN: 'rt-secret' },
      { CUSTOM_SECRET: 'custom-secret' },
      { TOKEN_PREFIX: 'prefix-secret' },
      { SECRET_VALUE: 'prefix-secret-2' },
      { API_KEY_PRIMARY: 'infix-secret' },
      { GITHUB_APP_PRIVATE_KEY: 'pem-secret' },
      { CI_JOB_JWT: 'jwt-secret' },
      { DATABASE_URL: 'postgres://u:p@h/db' },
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
        hostHome: fakeHome,
      }),
    ).toThrow(/duplicate toolchain/);
  });

  it('refuses non-linux platforms and missing/symlinked bwrap binaries in probeBwrapCapabilities', () => {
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

    // CLI refuses --no-seccomp on `run` and Windows-style paths in --toolchain.
    const noSeccompCli = spawnSync(
      process.execPath,
      [BWRAP_SCRIPT, 'run', '--no-seccomp', '--', '/usr/bin/true'],
      { encoding: 'utf8' },
    );
    expect(noSeccompCli.status).toBe(2);
    expect(noSeccompCli.stderr).toMatch(/unknown option --no-seccomp/);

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

  it('pins parseBwrapProbeOutput against missing binaries (126/127), unrelated errors, and genuine EPERM denials (kills M4/M5 in every lane)', () => {
    const hostNs = {
      user: 'user:[1]',
      mnt: 'mnt:[2]',
      pid: 'pid:[3]',
      net: 'net:[4]',
      ipc: 'ipc:[5]',
      uts: 'uts:[6]',
    };
    const makeOut = (nestedBlock) =>
      [
        'NS:user=user:[11]',
        'NS:mnt=mnt:[12]',
        'NS:pid=pid:[13]',
        'NS:net=net:[14]',
        'NS:ipc=ipc:[15]',
        'NS:uts=uts:[16]',
        '---MOUNTINFO---',
        '42 1 0:30 / / rw - tmpfs tmpfs rw',
        '---STATUS---',
        'CapEff:\t0000000000000000',
        'NoNewPrivs:\t1',
        'Seccomp:\t2',
        '---NESTED---',
        nestedBlock,
      ].join('\n');

    // Genuine denial shapes pass.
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
  });

  it('refuses intermediate/dangling symlink escapes and requireSeccomp=false before probing bwrap (kills M2/M7 in every lane)', async () => {
    const root = makeTempDir('vbw-preprobe-');
    const ctxDir = join(root, 'ctx');
    const prClone = join(root, 'clone');
    const outside = join(root, 'outside');
    const safeArt = join(root, 'art');
    mkdirSync(ctxDir, { recursive: true });
    mkdirSync(prClone, { recursive: true });
    mkdirSync(join(outside, 'nested'), { recursive: true });
    mkdirSync(safeArt, { recursive: true });
    const okCtx = writeHostContext(ctxDir);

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
  });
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

      // F4 regression: probing a custom bwrap binary outside /usr must still
      // bind-mount that exact binary and flip seccompNestedUsernsBlocked cleanly.
      const customDir = makeTempDir('vbw-custom-bin-');
      const customBwrap = join(customDir, 'custom-bwrap');
      copyFileSync(withSeccomp.bwrapPath, customBwrap);
      const customWith = probeBwrapCapabilities({
        bwrapBin: customBwrap,
        seccomp: true,
      });
      const customWithout = probeBwrapCapabilities({
        bwrapBin: customBwrap,
        seccomp: false,
      });
      expect(customWith.ok).toBe(true);
      expect(customWith.seccompNestedUsernsBlocked).toBe(true);
      expect(customWithout.ok).toBe(true);
      expect(customWithout.seccompNestedUsernsBlocked).toBe(false);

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
      const artifactDir = join(
        prClone,
        'tmp',
        'pr18900-verify-20261201-120001',
      );
      mkdirSync(ctxDir, { recursive: true });
      mkdirSync(artifactDir, { recursive: true });

      const ctx = writeHostContext(ctxDir);
      seedPassingArtifacts(artifactDir);

      // Symlink inside /work attempting to escape to host HOME.
      const hostHome = process.env.HOME;
      if (hostHome) {
        symlinkSync(hostHome, join(prClone, 'escape-home'));
      }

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
            hasRealKey: Boolean(process.env.OPENAI_API_KEY),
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
      expect(observed.hasRealKey).toBe(false);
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

    it('runs end-to-end through the real CLI `run --run-checker` entry point', () => {
      const root = makeTempDir('vbw-cli-');
      const ctxDir = join(root, 'ctx');
      const launcherDir = join(root, 'launcher');
      const prClone = join(root, 'pr-clone');
      const artifactDir = join(
        prClone,
        'tmp',
        'pr18900-verify-20261201-120002',
      );
      mkdirSync(ctxDir, { recursive: true });
      mkdirSync(artifactDir, { recursive: true });

      const ctx = writeHostContext(ctxDir);
      seedPassingArtifacts(artifactDir);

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
          '/usr/bin/printf',
          '%s\n',
          '--help',
        ],
        { encoding: 'utf8', timeout: 30000 },
      );
      expect(helpRes.status).toBe(0);
      const helpParsed = JSON.parse(helpRes.stdout);
      expect(helpParsed.ok).toBe(true);
      expect(helpParsed.stdout.trim()).toBe('--help');
    });

    it('fails closed on hardware-isolated/external PRs, tampered context digest, timeouts, and forged mode:bwrap without host execution-record', async () => {
      const root = makeTempDir('vbw-fail-');
      const ctxDir = join(root, 'ctx');
      const prClone = join(root, 'pr-clone');
      const artifactDir = join(
        prClone,
        'tmp',
        'pr18900-verify-20261201-120003',
      );
      mkdirSync(ctxDir, { recursive: true });
      mkdirSync(artifactDir, { recursive: true });
      seedPassingArtifacts(artifactDir);

      // 1. Hardware-isolated / external PR must be refused before launching bwrap.
      const extCtx = writeHostContext(ctxDir, {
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
      const okCtx = writeHostContext(ctxDir);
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
          headRefOid: HEAD_OID,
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
          expectedHead: HEAD_OID,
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
      mkdirSync(prClone, { recursive: true });
      mkdirSync(join(outside, 'nested'), { recursive: true });
      mkdirSync(trustedDir, { recursive: true });
      mkdirSync(standaloneArt, { recursive: true });
      writeFileSync(join(trustedDir, 'marker.txt'), 'trusted\n');

      const okCtx = writeHostContext(ctxDir);
      seedPassingArtifacts(standaloneArt);

      // 1. #A1 intermediate symlink (<clone>/tmp -> <outside>) refused before mkdirSync.
      symlinkSync(outside, join(prClone, 'tmp'));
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
      symlinkSync(join(root, 'does-not-exist'), join(prClone, 'dangling'));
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
    });
  },
);
