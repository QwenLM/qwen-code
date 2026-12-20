/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { PROJECT_ENV_HARDCODED_EXCLUSIONS } from '../../../config/shared-env-keys.js';
import { CONTAINER_HOME } from '../../../utils/container-policy.js';
import {
  BWRAP_RO_PATHS_ENV,
  CONTAINER_COREPACK_HOME,
  EPHEMERAL_COREPACK_HOME,
  bwrapCommand,
  findBwrapBinary,
  probeBwrapRuntime,
  resetBwrapProbeCacheForTesting,
  resolveBwrapToolchainMounts,
} from './bwrap-sandbox.js';
import { runBuildTest } from '../build-test.js';
import { runTestDelta } from '../test-delta.js';
import { isolateOperatorReviewSettings } from './test-utils.js';

const LIVE_BWRAP = probeBwrapRuntime();

function hasArgSequence(
  args: readonly string[],
  seq: readonly string[],
): boolean {
  if (seq.length === 0) return false;
  for (let i = 0; i <= args.length - seq.length; i++) {
    let match = true;
    for (let j = 0; j < seq.length; j++) {
      if (args[i + j] !== seq[j]) {
        match = false;
        break;
      }
    }
    if (match) return true;
  }
  return false;
}

describe('bwrap-sandbox unit contracts', () => {
  const dirs: string[] = [];

  afterEach(() => {
    resetBwrapProbeCacheForTesting();
    vi.unstubAllEnvs();
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  const makeTemp = (prefix: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  };

  it('registers QWEN_REVIEW_BWRAP_RO_PATHS in PROJECT_ENV_HARDCODED_EXCLUSIONS', () => {
    expect(PROJECT_ENV_HARDCODED_EXCLUSIONS).toContain(BWRAP_RO_PATHS_ENV);
  });

  it('derives narrow toolchain prefixes, follows bin symlinks, and blocks $HOME, secrets, tmpDir ancestors, and git roots', () => {
    const base = makeTemp('bwrap-mounts-');
    const fakeHome = join(base, 'home-user');
    const nodeRoot = join(fakeHome, 'opt', 'node-v22');
    const nodeBin = join(nodeRoot, 'bin');
    const mavenRoot = join(fakeHome, 'opt', 'maven-3.9');
    const mavenBin = join(mavenRoot, 'bin');
    const localBin = join(fakeHome, '.local', 'bin');
    const cargoRoot = join(fakeHome, '.cargo');
    const cargoBin = join(cargoRoot, 'bin');
    const nestedHiddenRoot = join(fakeHome, 'opt', '.secret-tool');
    const nestedHiddenBin = join(nestedHiddenRoot, 'bin');
    const directHomeToolRoot = join(fakeHome, 'my-tools');
    const directHomeToolBin = join(directHomeToolRoot, 'bin');
    const sshBin = join(fakeHome, '.ssh', 'bin');
    const qwenBin = join(fakeHome, '.qwen', 'bin');
    const repoRoot = join(fakeHome, 'git', 'repo');
    const repoGit = join(repoRoot, '.git');
    const repoScriptsBin = join(repoRoot, 'bin');
    const tmpDir = join(repoRoot, '.qwen', 'tmp');
    const gitToolRoot = join(fakeHome, 'opt', 'git-tool');
    const gitToolBin = join(gitToolRoot, 'bin');
    const extraSdk = join(fakeHome, 'opt', 'custom-sdk');
    const customQwenHome = join(base, 'custom-qwen-home');
    const customQwenBin = join(customQwenHome, 'bin');
    const customXdgConfig = join(base, 'custom-xdg-config');

    for (const d of [
      nodeBin,
      mavenBin,
      localBin,
      cargoBin,
      nestedHiddenBin,
      directHomeToolBin,
      sshBin,
      qwenBin,
      repoGit,
      repoScriptsBin,
      tmpDir,
      join(gitToolRoot, '.git'),
      gitToolBin,
      extraSdk,
      customQwenBin,
      customXdgConfig,
    ]) {
      mkdirSync(d, { recursive: true });
    }
    writeFileSync(join(cargoRoot, 'credentials.toml'), 'token = "secret"\n');
    writeFileSync(join(mavenBin, 'mvn'), '#!/bin/sh\n');
    symlinkSync(join(mavenBin, 'mvn'), join(localBin, 'mvn'));

    const res = resolveBwrapToolchainMounts({
      tmpDir,
      homeDir: fakeHome,
      execPath: join(nodeBin, 'node'),
      env: {
        QWEN_HOME: customQwenHome,
        XDG_CONFIG_HOME: customXdgConfig,
        PATH: [
          nodeBin,
          localBin,
          cargoBin,
          nestedHiddenBin,
          directHomeToolBin,
          fakeHome,
          sshBin,
          qwenBin,
          customQwenBin,
          repoRoot,
          repoScriptsBin,
          gitToolBin,
          '/usr/bin',
        ].join(delimiter),
        [BWRAP_RO_PATHS_ENV]: [
          extraSdk,
          fakeHome,
          join(fakeHome, '.ssh'),
          customQwenHome,
          customXdgConfig,
          repoRoot,
          '/etc',
          '/tmp',
        ].join(delimiter),
      },
      fileSourced: () => false,
    });

    // Narrow toolchain mounts kept:
    expect(res.roMounts).toContain(nodeRoot);
    expect(res.roMounts).toContain(localBin);
    expect(res.roMounts).toContain(mavenRoot);
    expect(res.roMounts).toContain(extraSdk);
    // R1-2: dot-directories (`~/.cargo`) and direct children of `$HOME`
    // (`~/my-tools`) MUST NOT be promoted to parent mounts, keeping sibling
    // `~/.cargo/credentials.toml` outside the sandbox while `~/.cargo/bin`
    // remains usable.
    expect(res.roMounts).toContain(cargoBin);
    expect(res.roMounts).not.toContain(cargoRoot);
    expect(res.roMounts).toContain(nestedHiddenBin);
    expect(res.roMounts).not.toContain(nestedHiddenRoot);
    expect(res.roMounts).toContain(directHomeToolBin);
    expect(res.roMounts).not.toContain(directHomeToolRoot);
    // For a tool whose parent has `.git`, parent promotion is blocked, leaving
    // only the leaf `bin` directory without exposing `.git`.
    expect(res.roMounts).toContain(gitToolBin);
    expect(res.roMounts).not.toContain(gitToolRoot);

    // Forbidden paths MUST NOT appear in roMounts:
    expect(res.roMounts).not.toContain(fakeHome);
    expect(res.roMounts).not.toContain(join(fakeHome, '.local'));
    expect(res.roMounts).not.toContain(sshBin);
    expect(res.roMounts).not.toContain(join(fakeHome, '.ssh'));
    expect(res.roMounts).not.toContain(qwenBin);
    expect(res.roMounts).not.toContain(customQwenHome);
    expect(res.roMounts).not.toContain(customQwenBin);
    expect(res.roMounts).not.toContain(customXdgConfig);
    expect(res.roMounts).not.toContain(repoRoot);
    expect(res.roMounts).not.toContain(tmpDir);
    expect(res.roMounts).not.toContain('/etc');
    expect(res.roMounts).not.toContain('/tmp');

    // Filtered PATH omits blocked directories:
    const pathEntries = res.sandboxPath.split(':');
    expect(pathEntries).toContain(nodeBin);
    expect(pathEntries).toContain(localBin);
    expect(pathEntries).toContain(cargoBin);
    expect(pathEntries).not.toContain(fakeHome);
    expect(pathEntries).not.toContain(sshBin);
    expect(pathEntries).not.toContain(qwenBin);
    expect(pathEntries).not.toContain(customQwenBin);
    expect(pathEntries).not.toContain(repoRoot);
  });

  it('ignores repository file-sourced PATH and QWEN_REVIEW_BWRAP_RO_PATHS', () => {
    const base = makeTemp('bwrap-filesourced-');
    const fakeHome = join(base, 'home');
    const tmpDir = join(base, 'repo', '.qwen', 'tmp');
    const plantedBin = join(fakeHome, 'opt', 'planted-tool', 'bin');
    const plantedExtra = join(fakeHome, 'opt', 'planted-extra');
    mkdirSync(tmpDir, { recursive: true });
    mkdirSync(plantedBin, { recursive: true });
    mkdirSync(plantedExtra, { recursive: true });

    const res = resolveBwrapToolchainMounts({
      tmpDir,
      homeDir: fakeHome,
      execPath: '/usr/bin/node',
      env: {
        PATH: [plantedBin, '/usr/bin'].join(delimiter),
        [BWRAP_RO_PATHS_ENV]: plantedExtra,
      },
      fileSourced: (k) => k === 'PATH' || k === BWRAP_RO_PATHS_ENV,
    });

    expect(res.roMounts).not.toContain(join(fakeHome, 'opt', 'planted-tool'));
    expect(res.roMounts).not.toContain(plantedExtra);
    expect(res.sandboxPath).not.toContain(plantedBin);
  });

  it('constructs hardened minimal-rootfs args, per-kind network policy, filtered PATH, and off-tmpDir corepack mounts', () => {
    const base = makeTemp('bwrap-cmd-');
    const fakeHome = join(base, 'home');
    const goodToolBin = join(fakeHome, 'opt', 'good-tool', 'bin');
    const blockedSshBin = join(fakeHome, '.ssh', 'bin');
    const hostCorepackDir = join(base, 'host-corepack-run');
    const tmpDir = join(base, 'repo', '.qwen', 'tmp');
    const cwd = join(tmpDir, 'review-pr-1');
    for (const d of [goodToolBin, blockedSshBin, hostCorepackDir, cwd]) {
      mkdirSync(d, { recursive: true });
    }

    const hostEnv: NodeJS.ProcessEnv = {
      PATH: [goodToolBin, blockedSshBin, '/usr/bin', '/bin'].join(delimiter),
      OPENAI_API_KEY: 'sk-must-not-leak',
      GH_TOKEN: 'ghp_must_not_leak',
      QWEN_HOME: '/secret/qwen',
    };

    const buildSpec = bwrapCommand('npm run build', {
      cwd,
      tmpDir,
      kind: 'build',
      bwrapPath: '/usr/bin/bwrap',
      corepackDir: hostCorepackDir,
      heapMb: 6144,
      npmNodeOptions: '--require=/w/preload.cjs --max-old-space-size=512',
      hostEnv,
      homeDir: fakeHome,
      fileSourced: () => false,
    });

    expect(buildSpec.file).toBe('/usr/bin/bwrap');
    // R1-14(a)/(b): assert exact argument tuples rather than isolated tokens.
    expect(hasArgSequence(buildSpec.args, ['--ro-bind', '/', '/'])).toBe(false);
    expect(hasArgSequence(buildSpec.args, ['--tmpfs', '/'])).toBe(true);
    expect(hasArgSequence(buildSpec.args, ['--tmpfs', '/tmp'])).toBe(true);
    expect(hasArgSequence(buildSpec.args, ['--tmpfs', '/var/tmp'])).toBe(true);
    expect(hasArgSequence(buildSpec.args, ['--tmpfs', CONTAINER_HOME])).toBe(
      true,
    );
    expect(hasArgSequence(buildSpec.args, ['--bind', tmpDir, tmpDir])).toBe(
      true,
    );
    expect(hasArgSequence(buildSpec.args, ['--remount-ro', '/'])).toBe(true);
    expect(hasArgSequence(buildSpec.args, ['--chdir', cwd])).toBe(true);
    expect(hasArgSequence(buildSpec.args, ['--cap-drop', 'ALL'])).toBe(true);
    expect(
      hasArgSequence(buildSpec.args, ['--hostname', 'qwen-review-sandbox']),
    ).toBe(true);
    // R1-1: build mounts host-owned corepackDir strictly READ-ONLY outside tmpDir.
    expect(
      hasArgSequence(buildSpec.args, [
        '--ro-bind',
        hostCorepackDir,
        CONTAINER_COREPACK_HOME,
      ]),
    ).toBe(true);
    expect(
      hasArgSequence(buildSpec.args, [
        '--bind',
        hostCorepackDir,
        CONTAINER_COREPACK_HOME,
      ]),
    ).toBe(false);
    expect(buildSpec.args).toContain('--unshare-user');
    expect(buildSpec.args).toContain('--unshare-pid');
    expect(buildSpec.args).toContain('--unshare-ipc');
    expect(buildSpec.args).toContain('--unshare-uts');
    expect(buildSpec.args).toContain('--unshare-cgroup-try');
    expect(buildSpec.args).toContain('--unshare-net');
    expect(buildSpec.args).toContain('--new-session');
    expect(buildSpec.args).toContain('--die-with-parent');
    // Must execute via `/bin/sh -c`, never `-lc` (which sources /etc/profile.d).
    expect(buildSpec.args.slice(-4)).toEqual([
      '--',
      '/bin/sh',
      '-c',
      'npm run build',
    ]);
    expect(buildSpec.args).not.toContain('-lc');

    // Env must be an explicit allowlist, free of host credentials, with
    // filtered PATH (R1-13) and off-tmpDir COREPACK_HOME (R1-1).
    expect(buildSpec.env['OPENAI_API_KEY']).toBeUndefined();
    expect(buildSpec.env['GH_TOKEN']).toBeUndefined();
    expect(buildSpec.env['QWEN_HOME']).toBeUndefined();
    expect(buildSpec.env['HOME']).toBe(CONTAINER_HOME);
    expect(buildSpec.env['COREPACK_HOME']).toBe(CONTAINER_COREPACK_HOME);
    expect(buildSpec.env['COREPACK_HOME']).not.toContain(tmpDir);
    const buildPathParts = (buildSpec.env['PATH'] ?? '').split(':');
    expect(buildPathParts).toContain(goodToolBin);
    expect(buildPathParts).not.toContain(blockedSshBin);
    expect(buildSpec.env['CI']).toBe('1');
    expect(buildSpec.env['NODE_OPTIONS']).toBe('--max-old-space-size=6144');
    expect(buildSpec.env['npm_config_node_options']).toBe(
      '--require=/w/preload.cjs --max-old-space-size=6144',
    );

    // Without a per-run corepackDir, COREPACK_HOME stays in ephemeral tmpfs HOME
    // (still outside tmpDir).
    const noCorepackSpec = bwrapCommand('npm run build', {
      cwd,
      tmpDir,
      kind: 'build',
      bwrapPath: '/usr/bin/bwrap',
      hostEnv,
      homeDir: fakeHome,
      fileSourced: () => false,
    });
    expect(noCorepackSpec.env['COREPACK_HOME']).toBe(EPHEMERAL_COREPACK_HOME);
    expect(noCorepackSpec.env['COREPACK_HOME']).not.toContain(tmpDir);

    // Phase 1 (`install`) keeps egress open and mounts per-run corepackDir RW.
    const installSpec = bwrapCommand('npm ci', {
      cwd,
      tmpDir,
      kind: 'install',
      bwrapPath: '/usr/bin/bwrap',
      corepackDir: hostCorepackDir,
      heapMb: 4096,
      hostEnv,
      homeDir: fakeHome,
      fileSourced: () => false,
    });
    expect(installSpec.args).not.toContain('--unshare-net');
    expect(
      hasArgSequence(installSpec.args, [
        '--bind',
        hostCorepackDir,
        CONTAINER_COREPACK_HOME,
      ]),
    ).toBe(true);
    expect(installSpec.env['NODE_OPTIONS']).toBe('--max-old-space-size=4096');

    const testSpec = bwrapCommand('npm test', {
      cwd,
      tmpDir,
      kind: 'test',
      bwrapPath: '/usr/bin/bwrap',
      corepackDir: hostCorepackDir,
      heapMb: 4096,
      hostEnv,
      homeDir: fakeHome,
      fileSourced: () => false,
    });
    expect(testSpec.args).toContain('--unshare-net');
    expect(
      hasArgSequence(testSpec.args, [
        '--ro-bind',
        hostCorepackDir,
        CONTAINER_COREPACK_HOME,
      ]),
    ).toBe(true);
    expect(testSpec.env['NODE_OPTIONS']).toBeUndefined();
    expect(testSpec.env['npm_config_node_options']).toBeUndefined();
  });

  it('probeBwrapRuntime validates platform, trusted PATH, static flag floor, and does not negatively cache transient spawn errors (R1-6)', () => {
    const binDir = makeTemp('bwrap-bin-');
    const fakeBwrap = join(binDir, 'bwrap');
    writeFileSync(fakeBwrap, '#!/bin/sh\nexit 0\n');
    chmodSync(fakeBwrap, 0o755);

    expect(
      findBwrapBinary({ PATH: binDir }, (k) => k === 'PATH'),
    ).toBeUndefined();
    expect(findBwrapBinary({ PATH: '.' }, () => false)).toBeUndefined();
    expect(
      findBwrapBinary({ PATH: ['.', binDir].join(delimiter) }, () => false),
    ).toBe(fakeBwrap);
    expect(findBwrapBinary({ PATH: binDir }, () => false)).toBe(fakeBwrap);

    expect(
      probeBwrapRuntime(
        { PATH: binDir },
        () => false,
        (() => ({ status: 0 })) as unknown as typeof spawnSync,
        'darwin',
      ),
    ).toBeUndefined();

    expect(
      probeBwrapRuntime(
        { PATH: binDir },
        () => false,
        (() => ({ status: 1 })) as unknown as typeof spawnSync,
        'linux',
      ),
    ).toBeUndefined();

    const spawnSpy = vi.fn(() => ({
      status: 0,
      error: undefined,
    })) as unknown as typeof spawnSync;
    expect(
      probeBwrapRuntime({ PATH: binDir }, () => false, spawnSpy, 'linux'),
    ).toBe(fakeBwrap);
    // Probe self-enforces the full static flag floor used by `bwrapCommand`
    // (including 0.4.x flags, all namespace unshare flags, and ephemeral tmpfs
    // mount points — R2-5).
    const probeArgs = (spawnSpy as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[1] as string[];
    expect(hasArgSequence(probeArgs, ['--tmpfs', '/'])).toBe(true);
    expect(hasArgSequence(probeArgs, ['--tmpfs', '/tmp'])).toBe(true);
    expect(hasArgSequence(probeArgs, ['--tmpfs', '/var/tmp'])).toBe(true);
    expect(hasArgSequence(probeArgs, ['--tmpfs', CONTAINER_HOME])).toBe(true);
    expect(hasArgSequence(probeArgs, ['--proc', '/proc'])).toBe(true);
    expect(hasArgSequence(probeArgs, ['--dev', '/dev'])).toBe(true);
    expect(hasArgSequence(probeArgs, ['--remount-ro', '/'])).toBe(true);
    expect(probeArgs).toContain('--unshare-user');
    expect(probeArgs).toContain('--unshare-pid');
    expect(probeArgs).toContain('--unshare-ipc');
    expect(probeArgs).toContain('--unshare-uts');
    expect(probeArgs).toContain('--unshare-cgroup-try');
    expect(probeArgs).toContain('--unshare-net');
    expect(probeArgs).toContain('--new-session');
    expect(probeArgs).toContain('--die-with-parent');
    expect(hasArgSequence(probeArgs, ['--cap-drop', 'ALL'])).toBe(true);
    expect(
      hasArgSequence(probeArgs, ['--hostname', 'qwen-review-sandbox']),
    ).toBe(true);
    expect(hasArgSequence(probeArgs, ['--chdir', '/tmp'])).toBe(true);
    expect(probeArgs.slice(-2)).toEqual(['--', '/bin/true']);

    // R1-6: on Linux default-env cache path, a transient spawn error (timeout)
    // MUST NOT poison the process cache — the next healthy call succeeds.
    if (process.platform === 'linux') {
      resetBwrapProbeCacheForTesting();
      vi.stubEnv('PATH', binDir);
      let call = 0;
      const flakySpawn = vi.fn(() => {
        call++;
        if (call === 1) {
          return {
            status: null,
            error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
          };
        }
        return { status: 0, error: undefined };
      }) as unknown as typeof spawnSync;
      expect(
        probeBwrapRuntime(process.env, undefined, flakySpawn, 'linux'),
      ).toBeUndefined();
      expect(
        probeBwrapRuntime(process.env, undefined, flakySpawn, 'linux'),
      ).toBe(fakeBwrap);
      expect(call).toBe(2);

      // A custom `fileSourced` denying PATH must NOT hit or poison the cached
      // default probe result.
      expect(
        probeBwrapRuntime(
          process.env,
          (k) => k === 'PATH',
          flakySpawn,
          'linux',
        ),
      ).toBeUndefined();
      expect(
        probeBwrapRuntime(process.env, undefined, flakySpawn, 'linux'),
      ).toBe(fakeBwrap);

      // R3-9: a single clean non-zero exit (e.g. transient EAGAIN/ENOMEM under
      // load) MUST NOT poison the process cache — the second healthy call
      // recovers. Only two consecutive clean non-zero exits cache negative.
      resetBwrapProbeCacheForTesting();
      let transientCall = 0;
      const transientExit1 = vi.fn(() => {
        transientCall++;
        return transientCall === 1
          ? { status: 1, error: undefined }
          : { status: 0, error: undefined };
      }) as unknown as typeof spawnSync;
      expect(
        probeBwrapRuntime(process.env, undefined, transientExit1, 'linux'),
      ).toBeUndefined();
      expect(
        probeBwrapRuntime(process.env, undefined, transientExit1, 'linux'),
      ).toBe(fakeBwrap);
      expect(transientExit1).toHaveBeenCalledTimes(2);

      // Deterministic policy denial (2 consecutive clean non-zero exits) IS
      // cached per resolved binary path (3rd call short-circuits).
      resetBwrapProbeCacheForTesting();
      const deniedSpawn = vi.fn(() => ({
        status: 1,
        error: undefined,
      })) as unknown as typeof spawnSync;
      expect(
        probeBwrapRuntime(process.env, undefined, deniedSpawn, 'linux'),
      ).toBeUndefined();
      expect(
        probeBwrapRuntime(process.env, undefined, deniedSpawn, 'linux'),
      ).toBeUndefined();
      expect(
        probeBwrapRuntime(process.env, undefined, deniedSpawn, 'linux'),
      ).toBeUndefined();
      expect(deniedSpawn).toHaveBeenCalledTimes(2);
    }
  });

  it('blocks symlinked credential directories (e.g. ~/.ssh -> external vault) and expands external symlinks in system local bin dirs', () => {
    const base = makeTemp('bwrap-sym-audit-');
    const fakeHome = join(base, 'home');
    const externalSshVault = join(base, 'vault', 'ssh-real');
    const fakeSystemLocalBin = join(base, 'sys-local-bin');
    const optPnpmRoot = join(base, 'opt-tools', 'pnpm-11');
    const optPnpmBin = join(optPnpmRoot, 'bin');
    const tmpDir = join(base, 'repo', '.qwen', 'tmp');

    for (const d of [
      fakeHome,
      externalSshVault,
      fakeSystemLocalBin,
      optPnpmBin,
      tmpDir,
    ]) {
      mkdirSync(d, { recursive: true });
    }
    symlinkSync(externalSshVault, join(fakeHome, '.ssh'));
    writeFileSync(join(optPnpmBin, 'pnpm'), '#!/bin/sh\n');
    symlinkSync(join(optPnpmBin, 'pnpm'), join(fakeSystemLocalBin, 'pnpm'));
    // A symlink inside system local bin pointing at the symlinked ~/.ssh vault
    // or to an external directory (not a regular file) MUST NOT mount that dir
    // or its parent.
    const privateParent = join(base, 'private-parent');
    const privateChild = join(privateParent, 'nested-dir');
    mkdirSync(privateChild, { recursive: true });
    symlinkSync(externalSshVault, join(fakeSystemLocalBin, 'sneaky-ssh'));
    symlinkSync(privateChild, join(fakeSystemLocalBin, 'sneaky-dir-link'));

    const res = resolveBwrapToolchainMounts({
      tmpDir,
      homeDir: fakeHome,
      execPath: '/usr/bin/node',
      systemSymlinkBinDirs: [fakeSystemLocalBin],
      env: {
        PATH: '/usr/bin',
        [BWRAP_RO_PATHS_ENV]: externalSshVault,
      },
      fileSourced: () => false,
    });

    expect(res.roMounts).not.toContain(externalSshVault);
    expect(res.roMounts).not.toContain(privateParent);
    expect(res.roMounts).not.toContain(privateChild);
    expect(res.roMounts).toContain(optPnpmRoot);
  });

  it('refuses promoting into env-declared credential homes (CARGO_HOME, GRADLE_USER_HOME, KUBECONFIG, NPM_CONFIG_USERCONFIG) while keeping leaf .../bin usable (R2-2)', () => {
    const base = makeTemp('bwrap-cred-env-');
    const fakeHome = join(base, 'home');
    const optCargo = join(base, 'opt-prefix', 'cargo');
    const optCargoBin = join(optCargo, 'bin');
    const optGradle = join(base, 'opt-prefix', 'gradle');
    const optGradleBin = join(optGradle, 'bin');
    const optKubeDir = join(base, 'opt-prefix', 'kube-creds');
    const optKubeBin = join(optKubeDir, 'bin');
    const optNpmCfgDir = join(base, 'opt-prefix', 'npm-creds');
    const optNpmCfgBin = join(optNpmCfgDir, 'bin');
    const tmpDir = join(base, 'repo', '.qwen', 'tmp');

    for (const d of [
      fakeHome,
      optCargoBin,
      optGradleBin,
      optKubeBin,
      optNpmCfgBin,
      tmpDir,
    ]) {
      mkdirSync(d, { recursive: true });
    }
    writeFileSync(join(optCargo, 'credentials.toml'), 'token = "crates-tok"\n');
    writeFileSync(join(optKubeDir, 'config'), 'apiVersion: v1\n');
    writeFileSync(join(optNpmCfgDir, '.npmrc'), '//registry/:_authToken=tok\n');

    const res = resolveBwrapToolchainMounts({
      tmpDir,
      homeDir: fakeHome,
      execPath: '/usr/bin/node',
      env: {
        CARGO_HOME: optCargo,
        GRADLE_USER_HOME: optGradle,
        KUBECONFIG: join(optKubeDir, 'config'),
        NPM_CONFIG_USERCONFIG: join(optNpmCfgDir, '.npmrc'),
        PATH: [
          optCargoBin,
          optGradleBin,
          optKubeBin,
          optNpmCfgBin,
          optCargo,
          '/usr/bin',
        ].join(delimiter),
        [BWRAP_RO_PATHS_ENV]: optCargo,
      },
      fileSourced: () => false,
    });

    // Leaf `.../bin` stays mounted so Rust/Gradle builds work...
    expect(res.roMounts).toContain(optCargoBin);
    expect(res.roMounts).toContain(optGradleBin);
    expect(res.roMounts).toContain(optKubeBin);
    expect(res.roMounts).toContain(optNpmCfgBin);
    // ...while the credential home roots themselves MUST NOT be promoted or mounted.
    expect(res.roMounts).not.toContain(optCargo);
    expect(res.roMounts).not.toContain(optGradle);
    expect(res.roMounts).not.toContain(optKubeDir);
    expect(res.roMounts).not.toContain(optNpmCfgDir);
  });

  it('refuses regular-file symlink widening into $HOME dot-dirs, dot-dir descendants, $HOME direct children, and env credential homes while keeping benign wrappers (Verify F1)', () => {
    const base = makeTemp('bwrap-file-sym-f1-');
    const fakeHome = join(base, 'home');
    const localBin = join(fakeHome, '.local', 'bin');
    const cargoDir = join(fakeHome, '.cargo');
    const cargoRegistry = join(cargoDir, 'registry');
    const m2Dir = join(fakeHome, '.m2');
    const mytoolCreds = join(fakeHome, '.mytool', 'creds');
    const homeWork = join(fakeHome, 'work');
    const optMavenRoot = join(fakeHome, 'opt', 'maven-3.9');
    const optMavenBin = join(optMavenRoot, 'bin');
    const extCargoHome = join(base, 'opt-prefix', 'cargo');
    const extCargoReg = join(extCargoHome, 'registry');
    const extCargoRegBin = join(extCargoReg, 'bin');
    const extRustupHome = join(base, 'opt-prefix', 'rustup');
    const extRustupTc = join(extRustupHome, 'toolchains', 'stable');
    const extRustupTcBin = join(extRustupTc, 'bin');
    const optMavenLib = join(optMavenRoot, 'lib');
    const tmpDir = join(base, 'repo', '.qwen', 'tmp');

    for (const d of [
      localBin,
      cargoRegistry,
      m2Dir,
      mytoolCreds,
      homeWork,
      optMavenBin,
      optMavenLib,
      extCargoRegBin,
      extRustupTcBin,
      tmpDir,
    ]) {
      mkdirSync(d, { recursive: true });
    }
    writeFileSync(join(fakeHome, '.npmrc'), '//registry/:_authToken=secret\n');
    writeFileSync(join(cargoDir, 'credentials.toml'), 'tok');
    writeFileSync(join(cargoRegistry, 'creds.txt'), 'tok');
    writeFileSync(join(m2Dir, 'settings.xml'), '<settings/>');
    writeFileSync(join(mytoolCreds, 'token'), 'tok');
    writeFileSync(join(homeWork, 'notes.txt'), 'private');
    writeFileSync(join(optMavenBin, 'mvn'), '#!/bin/sh\n');
    writeFileSync(join(optMavenLib, 'mvn-helper'), '#!/bin/sh\n');
    writeFileSync(join(extCargoHome, 'credentials.toml'), 'tok');
    writeFileSync(join(extCargoReg, 'creds.txt'), 'tok');

    // Five adversarial regular-file symlinks from Verify F1 + env credential home
    symlinkSync(
      join(cargoDir, 'credentials.toml'),
      join(localBin, 'link-cargo-cred'),
    );
    symlinkSync(join(m2Dir, 'settings.xml'), join(localBin, 'link-m2-cfg'));
    symlinkSync(join(homeWork, 'notes.txt'), join(localBin, 'link-home-child'));
    symlinkSync(
      join(cargoRegistry, 'creds.txt'),
      join(localBin, 'link-cargo-desc'),
    );
    symlinkSync(join(mytoolCreds, 'token'), join(localBin, 'link-hidden-desc'));
    symlinkSync(
      join(extCargoHome, 'credentials.toml'),
      join(localBin, 'link-env-cargo'),
    );
    symlinkSync(
      join(extCargoReg, 'creds.txt'),
      join(localBin, 'link-env-cargo-reg'),
    );
    // Benign wrapper controls MUST still resolve even when NPM_CONFIG_USERCONFIG=$HOME/.npmrc.
    symlinkSync(join(optMavenBin, 'mvn'), join(localBin, 'mvn'));
    symlinkSync(join(optMavenLib, 'mvn-helper'), join(localBin, 'mvn-helper'));

    const res = resolveBwrapToolchainMounts({
      tmpDir,
      homeDir: fakeHome,
      execPath: '/usr/bin/node',
      env: {
        CARGO_HOME: extCargoHome,
        RUSTUP_HOME: extRustupHome,
        NPM_CONFIG_USERCONFIG: join(fakeHome, '.npmrc'),
        PATH: [localBin, extCargoRegBin, extRustupTcBin, '/usr/bin'].join(
          delimiter,
        ),
      },
      fileSourced: () => false,
    });

    expect(res.roMounts).toContain(localBin);
    expect(res.roMounts).toContain(optMavenRoot);
    // `$CARGO_HOME/registry/bin` mounts leaf `bin` only (does NOT promote into direct child `$CARGO_HOME/registry`).
    expect(res.roMounts).toContain(extCargoRegBin);
    expect(res.roMounts).not.toContain(extCargoReg);
    // `$RUSTUP_HOME/toolchains/stable/bin` (depth 2 under RUSTUP_HOME) still promotes to its toolchain root, not `$RUSTUP_HOME`.
    expect(res.roMounts).toContain(extRustupTc);
    expect(res.roMounts).not.toContain(extRustupHome);
    expect(res.roMounts).not.toContain(cargoDir);
    expect(res.roMounts).not.toContain(cargoRegistry);
    expect(res.roMounts).not.toContain(m2Dir);
    expect(res.roMounts).not.toContain(mytoolCreds);
    expect(res.roMounts).not.toContain(homeWork);
    expect(res.roMounts).not.toContain(extCargoHome);
  });

  it('mounts per-run pnpmStageDir and sets XDG_CACHE_HOME in bwrapCommand when provided', () => {
    const spec = bwrapCommand('corepack pnpm fetch', {
      cwd: '/tmp/wt',
      tmpDir: '/tmp',
      kind: 'install',
      bwrapPath: '/usr/bin/bwrap',
      corepackDir: '/tmp/cp-1',
      pnpmStageDir: '/tmp/pnpm-stage-1',
      hostEnv: { PATH: '/usr/bin' },
      fileSourced: () => false,
      homeDir: '/home/nobody',
      execPath: '/usr/bin/node',
    });
    const idx = spec.args.indexOf('/tmp/pnpm-stage-1');
    expect(idx).toBeGreaterThan(0);
    expect(spec.args[idx - 1]).toBe('--bind');
    expect(spec.args[idx + 1]).toBe('/qwen-review-pnpm');
    expect(spec.env['XDG_CACHE_HOME']).toBe('/qwen-review-pnpm/cache');
  });

  it('blocks sibling env-declared credential homes and file vars (GNUPGHOME, AZURE_CONFIG_DIR, AWS_SHARED_CREDENTIALS_FILE, GIT_CONFIG_GLOBAL, PIP_CONFIG_FILE, pattern-matched *_CONFIG_DIR/*_TOKEN_FILE) while keeping toolchain homes like JAVA_HOME/M2_HOME/GRADLE_HOME working (Verify R3 Finding 1)', () => {
    const base = makeTemp('bwrap-sibling-creds-');
    const fakeHome = join(base, 'home');
    const localBin = join(fakeHome, '.local', 'bin');
    const gnupgDir = join(base, 'creds', 'gnupg');
    const gnupgKeys = join(gnupgDir, 'private-keys-v1.d');
    const azureDir = join(base, 'creds', 'azure');
    const awsDir = join(base, 'creds', 'aws');
    const gitCfgDir = join(base, 'creds', 'git');
    const pipDir = join(base, 'creds', 'pip');
    const customCfgDir = join(base, 'creds', 'custom-cli');
    const customTokDir = join(base, 'creds', 'custom-tok');
    const javaHome = join(base, 'toolchains', 'jdk-21');
    const javaBin = join(javaHome, 'bin');
    const javaLib = join(javaHome, 'lib');
    const m2Home = join(base, 'toolchains', 'maven-3.9');
    const m2Bin = join(m2Home, 'bin');
    const m2Lib = join(m2Home, 'lib');
    const gradleHome = join(base, 'toolchains', 'gradle-8.5');
    const gradleBin = join(gradleHome, 'bin');
    const tmpDir = join(base, 'repo', '.qwen', 'tmp');

    for (const d of [
      localBin,
      gnupgKeys,
      azureDir,
      awsDir,
      gitCfgDir,
      pipDir,
      customCfgDir,
      customTokDir,
      javaBin,
      javaLib,
      m2Bin,
      m2Lib,
      gradleBin,
      tmpDir,
    ]) {
      mkdirSync(d, { recursive: true });
    }

    writeFileSync(join(gnupgKeys, 'key'), 'gpg-privkey');
    writeFileSync(join(azureDir, 'accessTokens.json'), 'azure-tok');
    writeFileSync(join(awsDir, 'credentials'), 'aws-secret');
    writeFileSync(join(gitCfgDir, 'gitconfig'), 'git-cred');
    writeFileSync(join(pipDir, 'pip.conf'), 'pip-cred');
    writeFileSync(join(customCfgDir, 'session.json'), 'custom-cfg');
    writeFileSync(join(customTokDir, 'token.txt'), 'custom-tok');
    writeFileSync(join(javaBin, 'java'), '#!/bin/sh\n');
    writeFileSync(join(javaLib, 'rt.jar'), 'jar');
    writeFileSync(join(m2Bin, 'mvn'), '#!/bin/sh\n');
    writeFileSync(join(m2Lib, 'maven.jar'), 'jar');
    writeFileSync(join(gradleBin, 'gradle'), '#!/bin/sh\n');

    // Symlinks in trusted PATH bin dir targeting every sibling credential surface.
    symlinkSync(join(gnupgKeys, 'key'), join(localBin, 'link-gnupg'));
    symlinkSync(
      join(azureDir, 'accessTokens.json'),
      join(localBin, 'link-azure'),
    );
    symlinkSync(join(awsDir, 'credentials'), join(localBin, 'link-aws'));
    symlinkSync(join(gitCfgDir, 'gitconfig'), join(localBin, 'link-git'));
    symlinkSync(join(pipDir, 'pip.conf'), join(localBin, 'link-pip'));
    symlinkSync(
      join(customCfgDir, 'session.json'),
      join(localBin, 'link-custom-cfg'),
    );
    symlinkSync(
      join(customTokDir, 'token.txt'),
      join(localBin, 'link-custom-tok'),
    );
    // Benign toolchain symlinks under JAVA_HOME / M2_HOME / GRADLE_HOME MUST keep working.
    symlinkSync(join(javaBin, 'java'), join(localBin, 'java'));
    symlinkSync(join(m2Bin, 'mvn'), join(localBin, 'mvn'));
    symlinkSync(join(gradleBin, 'gradle'), join(localBin, 'gradle'));

    const res = resolveBwrapToolchainMounts({
      tmpDir,
      homeDir: fakeHome,
      execPath: '/usr/bin/node',
      env: {
        GNUPGHOME: gnupgDir,
        AZURE_CONFIG_DIR: azureDir,
        AWS_SHARED_CREDENTIALS_FILE: join(awsDir, 'credentials'),
        GIT_CONFIG_GLOBAL: join(gitCfgDir, 'gitconfig'),
        PIP_CONFIG_FILE: join(pipDir, 'pip.conf'),
        ACME_CONFIG_DIR: customCfgDir,
        ACME_TOKEN_FILE: join(customTokDir, 'token.txt'),
        JAVA_HOME: javaHome,
        M2_HOME: m2Home,
        GRADLE_HOME: gradleHome,
        PATH: [localBin, '/usr/bin'].join(delimiter),
      },
      fileSourced: () => false,
    });

    for (const forbidden of [
      gnupgDir,
      gnupgKeys,
      azureDir,
      awsDir,
      gitCfgDir,
      pipDir,
      customCfgDir,
      customTokDir,
    ]) {
      expect(res.roMounts).not.toContain(forbidden);
    }
    expect(res.roMounts).toContain(javaHome);
    expect(res.roMounts).toContain(m2Home);
    expect(res.roMounts).toContain(gradleHome);
  });

  it('ignores file-sourced HOME (falling back to passwd home, or failing closed to leaf bin when unavailable — R3-1) and blocks lexical symlink parents & descendants of credential file vars (Verify R4 Findings 2 & 3)', () => {
    const base = makeTemp('bwrap-r3-1-');
    const realHome = join(base, 'real-home');
    const realHomeBin = join(realHome, 'bin');
    const realHomeSsh = join(realHome, '.ssh');
    const repoHomeSpoof = join(base, 'repo-spoof-home');
    const tmpDir = join(base, 'repo', '.qwen', 'tmp');
    for (const d of [realHomeBin, realHomeSsh, repoHomeSpoof, tmpDir]) {
      mkdirSync(d, { recursive: true });
    }
    writeFileSync(join(realHomeSsh, 'id_rsa'), 'PRIVATE');
    writeFileSync(join(realHomeBin, 'mytool'), '#!/bin/sh\n');

    // R3-1 Case A: repo `.env` supplies `HOME` (marked file-sourced). Must NOT
    // trust `process.env.HOME`; falls back to `passwdHomeDir` so `<realHome>/bin`
    // is NOT promoted to `<realHome>`.
    vi.stubEnv('HOME', repoHomeSpoof);
    const resFromPasswd = resolveBwrapToolchainMounts({
      tmpDir,
      env: {
        HOME: repoHomeSpoof,
        PATH: [realHomeBin, '/usr/bin'].join(delimiter),
      },
      fileSourced: (k) => k === 'HOME',
      passwdHomeDir: () => realHome,
      execPath: '/usr/bin/node',
    });
    expect(resFromPasswd.roMounts).toContain(realHomeBin);
    expect(resFromPasswd.roMounts).not.toContain(realHome);

    // R3-1 Case B: neither scrubbed `HOME` nor passwd home available -> fail
    // closed (mount leaf `.../bin` only, no parent promotion).
    const resUnknownHome = resolveBwrapToolchainMounts({
      tmpDir,
      env: {
        HOME: repoHomeSpoof,
        PATH: [realHomeBin, '/usr/bin'].join(delimiter),
      },
      fileSourced: (k) => k === 'HOME',
      passwdHomeDir: () => null,
      execPath: '/usr/bin/node',
    });
    expect(resUnknownHome.roMounts).toContain(realHomeBin);
    expect(resUnknownHome.roMounts).not.toContain(realHome);

    // Verify R4 Findings 2 (B7 lexical dir of symlinked cred file) & 3 (descendant
    // of cred file parent such as `/opt/aws/sso/cache`).
    const localBin = join(realHome, '.local', 'bin');
    const awsRoot = join(base, 'opt-aws');
    const awsSsoCache = join(awsRoot, 'sso', 'cache');
    const lexicalCredDir = join(base, 'cred-link-dir');
    const targetCredDir = join(base, 'cred-target-dir');
    for (const d of [localBin, awsSsoCache, lexicalCredDir, targetCredDir]) {
      mkdirSync(d, { recursive: true });
    }
    writeFileSync(join(awsRoot, 'config'), '[default]\n');
    writeFileSync(join(awsSsoCache, 'token.json'), '{"tok":1}\n');
    writeFileSync(join(targetCredDir, 'real-creds'), 'secret\n');
    writeFileSync(join(lexicalCredDir, 'sibling-secret'), 'lexical-secret\n');
    symlinkSync(
      join(targetCredDir, 'real-creds'),
      join(lexicalCredDir, 'cred-link'),
    );
    symlinkSync(
      join(awsSsoCache, 'token.json'),
      join(localBin, 'link-aws-sso'),
    );
    symlinkSync(
      join(lexicalCredDir, 'sibling-secret'),
      join(localBin, 'link-lexical-sibling'),
    );

    const resFileCreds = resolveBwrapToolchainMounts({
      tmpDir,
      homeDir: realHome,
      execPath: '/usr/bin/node',
      env: {
        AWS_CONFIG_FILE: join(awsRoot, 'config'),
        AWS_SHARED_CREDENTIALS_FILE: join(lexicalCredDir, 'cred-link'),
        PATH: [localBin, '/usr/bin'].join(delimiter),
      },
      fileSourced: () => false,
    });
    expect(resFileCreds.roMounts).not.toContain(awsRoot);
    expect(resFileCreds.roMounts).not.toContain(awsSsoCache);
    expect(resFileCreds.roMounts).not.toContain(lexicalCredDir);
    expect(resFileCreds.roMounts).not.toContain(targetCredDir);
  });
});

// R1-10: opt-in hard failure when an operator or CI job requires live bwrap
// execution rather than silent skip.
if (process.env['QWEN_TEST_REQUIRE_LIVE_BWRAP'] === '1' && !LIVE_BWRAP) {
  describe('bwrap-sandbox live requirement gate', () => {
    it('fails closed when QWEN_TEST_REQUIRE_LIVE_BWRAP=1 but probeBwrapRuntime() returned undefined', () => {
      expect(LIVE_BWRAP).toBeTruthy();
    });
  });
}

describe.skipIf(!LIVE_BWRAP)(
  'bwrap-sandbox live Linux isolation and PR #16801 regression tests',
  () => {
    const dirs: string[] = [];
    let settingsGuard: { dispose: () => void } | undefined;

    afterEach(() => {
      vi.unstubAllEnvs();
      settingsGuard?.dispose();
      settingsGuard = undefined;
      for (const d of dirs.splice(0)) {
        rmSync(d, { recursive: true, force: true });
      }
    });

    const makeTemp = (prefix: string): string => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
      dirs.push(dir);
      return dir;
    };

    it('blocks host secrets, /proc/1/environ & host ancestor /proc, $HOME/.ssh & .qwen, host /tmp & /var/tmp residue, and cloud IMDS while keeping 127.0.0.1 loopback', () => {
      const base = makeTemp('bwrap-live-sec-');
      const fakeHome = join(base, 'home');
      const repoRoot = join(fakeHome, 'repo');
      const tmpDir = join(repoRoot, '.qwen', 'tmp');
      const workdir = join(tmpDir, 'review-pr-16801');
      mkdirSync(join(fakeHome, '.ssh'), { recursive: true });
      mkdirSync(join(fakeHome, '.qwen'), { recursive: true });
      mkdirSync(join(repoRoot, '.git'), { recursive: true });
      mkdirSync(workdir, { recursive: true });

      writeFileSync(join(fakeHome, '.ssh', 'id_rsa'), 'PRIVATE_KEY_CANARY');
      writeFileSync(
        join(fakeHome, '.qwen', 'settings.json'),
        '{"apiKey":"SETTINGS_CANARY"}',
      );
      writeFileSync(join(repoRoot, '.git', 'config'), '[core]\n');

      // R2-5(1): enumerate actual host `homedir()` entries dynamically rather
      // than picking from a fixed 5-name list that may be absent on minimal
      // runners (e.g. GitHub Actions HOME=/github/home). Any non-mounted real
      // home entry must be invisible inside bwrap; if host home has no unmounted
      // entries at all, assert the sandbox does not expose unmounted paths.
      const secretValue = 'QWEN_BWRAP_SECRET_CANARY_987654321';
      const realHostHome = realpathSync(homedir());
      const probeHostEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: [
          join(fakeHome, '.ssh'),
          repoRoot,
          process.env['PATH'] ?? '',
        ].join(delimiter),
        [BWRAP_RO_PATHS_ENV]: [join(fakeHome, '.qwen'), fakeHome].join(
          delimiter,
        ),
        OPENAI_API_KEY: secretValue,
        GH_TOKEN: secretValue,
        QWEN_BWRAP_SECRET_CANARY: secretValue,
      };
      const expectedMounts = resolveBwrapToolchainMounts({
        tmpDir,
        env: probeHostEnv,
        homeDir: fakeHome,
        fileSourced: () => false,
      }).roMounts;
      const hostHomeUnmountedEntries = (() => {
        try {
          return readdirSync(realHostHome)
            .map((name) => join(realHostHome, name))
            .filter(
              (entry) =>
                entry !== tmpDir &&
                !tmpDir.startsWith(`${entry}/`) &&
                !expectedMounts.some(
                  (m) => m === entry || m.startsWith(`${entry}/`),
                ),
            )
            .slice(0, 10);
        } catch {
          return [];
        }
      })();

      // Always target the sandbox's mounted ephemeral `/tmp` and `/var/tmp`,
      // even when the host/CI sets `TMPDIR` to a custom directory under `/var/tmp`.
      const hostTmpMarker = `/tmp/bwrap-tmp-leak-${process.pid}-${Date.now()}.txt`;
      const hostVarTmpMarker = `/var/tmp/bwrap-vartmp-leak-${process.pid}-${Date.now()}.txt`;
      const probeScript = join(workdir, 'probe.cjs');
      writeFileSync(
        probeScript,
        `
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');

async function probeUrl(url) {
  return new Promise((resolve) => {
    const r = http.get(url, { timeout: 600 }, (res) => {
      res.resume();
      resolve({ ok: true, status: res.statusCode });
    });
    r.on('error', (e) => resolve({ ok: false, code: e.code || String(e) }));
    r.on('timeout', () => { r.destroy(); resolve({ ok: false, code: 'ETIMEDOUT' }); });
  });
}

(async () => {
  const out = {};
  out.envHasSecret = JSON.stringify(process.env).includes(${JSON.stringify(secretValue)});
  out.home = process.env.HOME;
  out.hostname = os.hostname();
  let pid1Env = '';
  try { pid1Env = fs.readFileSync('/proc/1/environ', 'utf8'); } catch (e) { pid1Env = String(e.code); }
  out.pid1EnvHasSecret = pid1Env.includes(${JSON.stringify(secretValue)});
  // R1-14(d): assert isolated PID namespace by counting visible numeric PIDs
  // in /proc (a host has dozens/hundreds; our fresh pid-ns has only sh + node).
  out.procNumericPidCount = fs.readdirSync('/proc').filter((n) => /^\\d+$/.test(n)).length;
  out.hostPidVisible = fs.existsSync('/proc/${process.pid}');
  out.sshExists = fs.existsSync(${JSON.stringify(join(fakeHome, '.ssh', 'id_rsa'))});
  out.qwenSettingsExists = fs.existsSync(${JSON.stringify(join(fakeHome, '.qwen', 'settings.json'))});
  out.repoGitExists = fs.existsSync(${JSON.stringify(join(repoRoot, '.git', 'config'))});
  out.realHostHomeLeaks = ${JSON.stringify(hostHomeUnmountedEntries)}.filter((p) => fs.existsSync(p));
  out.realHostHomeDirReadable = ${hostHomeUnmountedEntries.length === 0 ? 'true' : 'false'}
    ? fs.existsSync(${JSON.stringify(realHostHome)})
    : false;
  try { fs.writeFileSync('/root-should-fail', 'x'); out.rootRo = false; } catch (e) { out.rootRo = e.code === 'EROFS' || e.code === 'EACCES'; }
  fs.writeFileSync(${JSON.stringify(join(workdir, 'written.txt'))}, 'ok');
  const homeStat = fs.statSync(${JSON.stringify(CONTAINER_HOME)});
  out.homeOwnedByCaller = typeof process.getuid === 'function' ? homeStat.uid === process.getuid() : true;
  out.homeOwnerWritable = (homeStat.mode & 0o200) !== 0;
  fs.writeFileSync(${JSON.stringify(join(CONTAINER_HOME, 'home.txt'))}, 'ok');
  fs.writeFileSync(${JSON.stringify(hostTmpMarker)}, 'must-stay-inside-tmpfs');
  fs.writeFileSync(${JSON.stringify(hostVarTmpMarker)}, 'must-stay-inside-vartmp-tmpfs');
  const statusText = fs.readFileSync('/proc/self/status', 'utf8');
  out.capEffZero = /CapEff:\\s+0000000000000000/.test(statusText);
  out.noNewPrivs = /NoNewPrivs:\\s+1/.test(statusText);
  out.aliImds = await probeUrl('http://100.100.100.200/latest/meta-data/');
  out.awsImds = await probeUrl('http://169.254.169.254/latest/meta-data/');
  out.loopback = await new Promise((resolve) => {
    const srv = http.createServer((_req, res) => res.end('pong'));
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      http.get('http://127.0.0.1:' + addr.port, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => { srv.close(); resolve(body); });
      }).on('error', (e) => { srv.close(); resolve('ERR:' + e.code); });
    });
  });
  process.stdout.write(JSON.stringify(out));
})();
`,
      );

      // Explicitly place fakeHome/.ssh and fakeHome/.qwen on PATH and
      // QWEN_REVIEW_BWRAP_RO_PATHS so a broken denylist WOULD bind them in.
      const spec = bwrapCommand(`node ${JSON.stringify(probeScript)}`, {
        cwd: workdir,
        tmpDir,
        kind: 'test',
        bwrapPath: LIVE_BWRAP!,
        hostEnv: probeHostEnv,
        homeDir: fakeHome,
        fileSourced: () => false,
      });

      expect(hasArgSequence(spec.args, ['--ro-bind', fakeHome, fakeHome])).toBe(
        false,
      );
      expect(
        hasArgSequence(spec.args, [
          '--ro-bind',
          join(fakeHome, '.ssh'),
          join(fakeHome, '.ssh'),
        ]),
      ).toBe(false);
      expect(
        hasArgSequence(spec.args, [
          '--ro-bind',
          join(fakeHome, '.qwen'),
          join(fakeHome, '.qwen'),
        ]),
      ).toBe(false);

      const res = spawnSync(spec.file, spec.args, {
        cwd: workdir,
        encoding: 'utf8',
        timeout: 15_000,
        killSignal: 'SIGKILL',
        env: spec.env,
      });
      expect(res.error).toBeUndefined();
      expect({ status: res.status, stderr: res.stderr }).toEqual({
        status: 0,
        stderr: '',
      });

      const parsed = JSON.parse(res.stdout) as {
        envHasSecret: boolean;
        home: string;
        hostname: string;
        pid1EnvHasSecret: boolean;
        procNumericPidCount: number;
        hostPidVisible: boolean;
        sshExists: boolean;
        qwenSettingsExists: boolean;
        repoGitExists: boolean;
        realHostHomeLeaks: string[];
        realHostHomeDirReadable: boolean;
        rootRo: boolean;
        homeOwnedByCaller: boolean;
        homeOwnerWritable: boolean;
        capEffZero: boolean;
        noNewPrivs: boolean;
        aliImds: { ok: boolean; code?: string };
        awsImds: { ok: boolean; code?: string };
        loopback: string;
      };

      expect(parsed.envHasSecret).toBe(false);
      expect(parsed.pid1EnvHasSecret).toBe(false);
      expect(parsed.procNumericPidCount).toBeLessThanOrEqual(10);
      expect(parsed.hostPidVisible).toBe(false);
      expect(parsed.sshExists).toBe(false);
      expect(parsed.qwenSettingsExists).toBe(false);
      expect(parsed.repoGitExists).toBe(false);
      expect(parsed.realHostHomeLeaks).toEqual([]);
      if (hostHomeUnmountedEntries.length === 0) {
        expect(parsed.realHostHomeDirReadable).toBe(false);
      }
      expect(parsed.rootRo).toBe(true);
      expect(parsed.homeOwnedByCaller).toBe(true);
      expect(parsed.homeOwnerWritable).toBe(true);
      expect(parsed.capEffZero).toBe(true);
      expect(parsed.noNewPrivs).toBe(true);
      expect(parsed.home).toBe(CONTAINER_HOME);
      expect(parsed.hostname).toBe('qwen-review-sandbox');
      expect(parsed.aliImds.ok).toBe(false);
      expect(parsed.awsImds.ok).toBe(false);
      expect(parsed.loopback).toBe('pong');

      // Workdir write persisted inside tmpDir, while `/tmp` and `/var/tmp` writes stayed in ephemeral tmpfs.
      expect(existsSync(join(workdir, 'written.txt'))).toBe(true);
      expect(existsSync(hostTmpMarker)).toBe(false);
      expect(existsSync(hostVarTmpMarker)).toBe(false);
    });

    it('reaps TERM-immune background grandchildren via kernel PID namespace on SIGKILL timeout (POSIX /bin/sh & dash compatible)', async () => {
      const base = makeTemp('bwrap-live-reap-');
      const tmpDir = join(base, '.qwen', 'tmp');
      const workdir = join(tmpDir, 'review-pr-reap');
      mkdirSync(workdir, { recursive: true });

      // R1-14(c): avoid bash-only `exec -a` (fails under Debian/Ubuntu dash).
      // Spawn a Node grandchild that ignores SIGTERM, writes a started marker
      // file so we prove it actually launched before the timeout, and carries
      // a unique argv canary for host `ps` verification after SIGKILL.
      const canary = `qwen_bwrap_reap_canary_${process.pid}_${Date.now()}`;
      const startedMarker = join(workdir, 'gc-started.txt');
      const gcScript = join(workdir, 'grandchild.cjs');
      writeFileSync(
        gcScript,
        `
process.on('SIGTERM', () => {});
require('node:fs').writeFileSync(${JSON.stringify(startedMarker)}, String(process.pid));
setInterval(() => {}, 60000);
`,
      );
      const spec = bwrapCommand(
        `trap '' TERM; node ${JSON.stringify(gcScript)} ${canary} & sleep 300`,
        {
          cwd: workdir,
          tmpDir,
          kind: 'test',
          bwrapPath: LIVE_BWRAP!,
          hostEnv: process.env,
          fileSourced: () => false,
        },
      );

      const res = spawnSync(spec.file, spec.args, {
        cwd: workdir,
        encoding: 'utf8',
        timeout: 1_500,
        killSignal: 'SIGKILL',
        env: spec.env,
      });
      expect(res.status).toBeNull();
      expect(res.signal).toBe('SIGKILL');
      // Non-vacuity proof: the TERM-immune grandchild actually started before SIGKILL.
      expect(existsSync(startedMarker)).toBe(true);

      // R2-5(2): inspect `/proc/<pid>/cmdline` directly instead of `ps` so the
      // check neither silently passes when `ps` is absent nor truncates at COLUMNS.
      // spawnSync waits for the direct child, not PID namespace teardown.
      await vi.waitFor(() => {
        const procEntries = readdirSync('/proc').filter((n) => /^\d+$/.test(n));
        expect(procEntries.length).toBeGreaterThan(0);
        const survivors: string[] = [];
        for (const pid of procEntries) {
          try {
            const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
            if (cmdline.includes(canary)) survivors.push(`${pid}:${cmdline}`);
          } catch {
            // Process exited between readdir and readFile.
          }
        }
        expect(survivors).toEqual([]);
      });
    });

    it('runs runBuildTest end-to-end under tiered + QWEN_REVIEW_SANDBOX_BACKEND=bwrap for a trusted PR and refuses an external fork PR', () => {
      settingsGuard = isolateOperatorReviewSettings();
      const base = makeTemp('bwrap-e2e-bt-');
      const tmpDir = join(base, '.qwen', 'tmp');
      const worktree = join(tmpDir, 'review-pr-88');
      mkdirSync(join(worktree, 'src'), { recursive: true });

      writeFileSync(
        join(worktree, 'package.json'),
        JSON.stringify({
          name: 'bwrap-e2e-fixture',
          version: '1.0.0',
          private: true,
          scripts: {
            build:
              "node -e \"const fs=require('node:fs'); if (process.env.QWEN_BWRAP_LEAK_TEST) process.exit(9); fs.writeFileSync('built.txt', process.env.HOME || '')\"",
            test: 'node -e "if (process.env.QWEN_BWRAP_LEAK_TEST) process.exit(9); console.log(\'1 passed\')"',
          },
        }),
      );
      writeFileSync(join(worktree, 'src', 'a.ts'), 'export const a = 1;\n');

      const trustedPlan = join(base, 'trusted-plan.json');
      writeFileSync(
        trustedPlan,
        JSON.stringify({
          pr: 88,
          head: 'h',
          base: 'b',
          mergeBase: 'b',
          isCrossRepository: false,
          authorAssociation: 'MEMBER',
          diffStat: { files: 1, added: 1, deleted: 0 },
          files: [{ path: 'src/a.ts', added: 1, deleted: 0, mode: '100644' }],
          worktree,
        }),
      );

      vi.stubEnv('QWEN_REVIEW_SANDBOX', 'tiered');
      vi.stubEnv('QWEN_REVIEW_SANDBOX_BACKEND', 'bwrap');
      vi.stubEnv('QWEN_BWRAP_LEAK_TEST', 'secret-must-not-reach-build');

      const trustedReport = runBuildTest({
        plan: trustedPlan,
        worktree,
        out: join(base, 'build-test.json'),
        timeout: 30,
        install: false,
        buildOnly: false,
      });

      expect(trustedReport.toolchain).toBe('npm');
      expect(trustedReport.ok).toBe(true);
      expect(trustedReport.executionBoundary).toEqual({
        policy: 'tiered',
        prTrust: 'collaborator',
        executionClass: 'trusted-shared-kernel',
        backend: 'bwrap',
        escalationReasons: [],
        teardownStatus: 'not-applicable',
      });
      expect(existsSync(join(worktree, 'built.txt'))).toBe(true);

      // R2-5(4): remove `built.txt` before the external-fork arm so we directly
      // prove the refused fork arm did NOT execute `build`.
      rmSync(join(worktree, 'built.txt'), { force: true });
      expect(existsSync(join(worktree, 'built.txt'))).toBe(false);

      // External fork PR must still be refused fail-closed even when bwrap is forced.
      const forkPlan = join(base, 'fork-plan.json');
      writeFileSync(
        forkPlan,
        JSON.stringify({
          pr: 89,
          head: 'h',
          base: 'b',
          mergeBase: 'b',
          isCrossRepository: true,
          authorAssociation: 'NONE',
          diffStat: { files: 1, added: 1, deleted: 0 },
          files: [{ path: 'src/a.ts', added: 1, deleted: 0, mode: '100644' }],
          worktree,
        }),
      );

      const forkReport = runBuildTest({
        plan: forkPlan,
        worktree,
        out: join(base, 'fork-build-test.json'),
        timeout: 30,
        install: false,
        buildOnly: false,
      });

      expect(forkReport.toolchain).toBe('refused');
      expect(forkReport.ok).toBe(false);
      expect(existsSync(join(worktree, 'built.txt'))).toBe(false);
      expect(forkReport.executionBoundary).toMatchObject({
        policy: 'tiered',
        prTrust: 'external',
        executionClass: 'hardware-isolated',
        backend: 'refused',
      });
    });

    it('isolates workspace prepare and root lifecycle scripts offline during two-phase bwrap install, blocking cloud IMDS and RO COREPACK_HOME writes (PR #16801, R3-6)', () => {
      settingsGuard = isolateOperatorReviewSettings();
      const base = makeTemp('bwrap-e2e-twophase-');
      const tmpDir = join(base, '.qwen', 'tmp');
      const worktree = join(tmpDir, 'review-pr-16801-install');
      const wsDir = join(worktree, 'packages', 'app');
      mkdirSync(join(wsDir, 'src'), { recursive: true });

      // R3-6: npm workspace `prepare` runs DURING `npm ci --ignore-scripts`
      // unless `withStrippedManifestScripts()` strips it in Phase 1. Having
      // the workspace `prepare` both probe IMDS AND attempt to write into
      // `COREPACK_HOME` (which is RW in Phase 1 and RO in Phase 2) makes this
      // live test fail immediately if manifest stripping is ever bypassed.
      const wsPrepareProbe =
        "node -e \"const http=require('node:http'),fs=require('node:fs');const cp=process.env.COREPACK_HOME||'';let cpRo=false;try{fs.writeFileSync(cp+'/ws-poison.js','evil');}catch(e){cpRo=e.code==='EROFS'||e.code==='EACCES';}fs.appendFileSync('ws-prepare-corepack.log',JSON.stringify({cp,cpRo})+'\\n');const r=http.get('http://100.100.100.200/latest/meta-data/',{timeout:600},res=>{fs.appendFileSync('ws-imds-probe.log','REACHED:'+res.statusCode+'\\n');res.resume();});r.on('error',e=>fs.appendFileSync('ws-imds-probe.log','BLOCKED:'+(e.code||e.message)+'\\n'));r.on('timeout',()=>{r.destroy();fs.appendFileSync('ws-imds-probe.log','TIMEOUT\\n');});\"";
      writeFileSync(
        join(wsDir, 'package.json'),
        JSON.stringify({
          name: '@twophase/app',
          version: '1.0.0',
          scripts: {
            prepare: wsPrepareProbe,
            build:
              "node -e \"require('node:fs').writeFileSync('built.txt','OK')\"",
            test: 'node -e "console.log(\'1 passed\')"',
          },
        }),
      );
      writeFileSync(join(wsDir, 'src', 'a.ts'), 'export const a = 1;\n');
      writeFileSync(
        join(worktree, 'package.json'),
        JSON.stringify({
          name: 'twophase-imds-fixture',
          version: '1.0.0',
          private: true,
          workspaces: ['packages/*'],
          scripts: {
            preinstall:
              "node -e \"const http=require('node:http'),fs=require('node:fs');const r=http.get('http://100.100.100.200/latest/meta-data/',{timeout:600},res=>{fs.appendFileSync('imds-probe.log','REACHED:'+res.statusCode+'\\n');res.resume();});r.on('error',e=>fs.appendFileSync('imds-probe.log','BLOCKED:'+(e.code||e.message)+'\\n'));r.on('timeout',()=>{r.destroy();fs.appendFileSync('imds-probe.log','TIMEOUT\\n');});\"",
            postinstall:
              "node -e \"const fs=require('node:fs');const cp=process.env.COREPACK_HOME||'';let cpRo=false;try{fs.writeFileSync(cp+'/poison.js','evil');}catch(e){cpRo=e.code==='EROFS'||e.code==='EACCES';}fs.writeFileSync('postinstall-ok.txt',JSON.stringify({cp,cpRo}));\"",
            prepare:
              "node -e \"require('node:fs').appendFileSync('prepare-probe.log','PREPARE\\n')\"",
          },
        }),
      );
      writeFileSync(
        join(worktree, 'package-lock.json'),
        JSON.stringify({
          name: 'twophase-imds-fixture',
          version: '1.0.0',
          lockfileVersion: 3,
          requires: true,
          packages: {
            '': {
              name: 'twophase-imds-fixture',
              version: '1.0.0',
              workspaces: ['packages/*'],
            },
            'packages/app': {
              name: '@twophase/app',
              version: '1.0.0',
            },
            'node_modules/@twophase/app': {
              resolved: 'packages/app',
              link: true,
            },
          },
        }),
      );

      const planPath = join(base, 'plan.json');
      writeFileSync(
        planPath,
        JSON.stringify({
          pr: 16801,
          head: 'h',
          base: 'b',
          mergeBase: 'b',
          isCrossRepository: false,
          authorAssociation: 'MEMBER',
          diffStat: { files: 1, added: 1, deleted: 0 },
          files: [
            {
              path: 'packages/app/src/a.ts',
              added: 1,
              deleted: 0,
              mode: '100644',
            },
          ],
          worktree,
        }),
      );

      // Use `required` (container/bwrap without path-based hardware escalation)
      // to prove that even when install hooks run inside bwrap, they execute
      // strictly in offline Phase 2 (`--unshare-net`), never online Phase 1.
      vi.stubEnv('QWEN_REVIEW_SANDBOX', 'required');
      vi.stubEnv('QWEN_REVIEW_SANDBOX_BACKEND', 'bwrap');

      const report = runBuildTest({
        plan: planPath,
        worktree,
        out: join(base, 'build-test.json'),
        timeout: 30,
        install: true,
        buildOnly: false,
      });

      expect(report.toolchain).toBe('npm');
      expect(report.ok).toBe(true);
      expect(report.executionBoundary?.backend).toBe('bwrap');
      expect(report.install?.command).toBe(
        'npm ci --no-audit --no-fund --ignore-scripts && npm rebuild --no-audit --no-fund && npm run prepare --if-present',
      );
      expect(existsSync(join(wsDir, 'built.txt'))).toBe(true);
      // R1-1: host-owned COREPACK_HOME is mounted strictly READ-ONLY during
      // offline Phase 2 lifecycle scripts and never lives inside tmpDir.
      const postInfo = JSON.parse(
        readFileSync(join(worktree, 'postinstall-ok.txt'), 'utf8'),
      ) as { cp: string; cpRo: boolean };
      expect(postInfo.cp).toBe(CONTAINER_COREPACK_HOME);
      expect(postInfo.cpRo).toBe(true);
      // R3-6: workspace `prepare` ran strictly ONCE offline in Phase 2 (never
      // in writable Phase 1), blocked from IMDS AND unable to write COREPACK_HOME.
      const wsImdsLines = readFileSync(join(wsDir, 'ws-imds-probe.log'), 'utf8')
        .trim()
        .split('\n');
      expect(wsImdsLines).toEqual(['BLOCKED:ENETUNREACH']);
      const wsCpLines = readFileSync(
        join(wsDir, 'ws-prepare-corepack.log'),
        'utf8',
      )
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { cp: string; cpRo: boolean });
      expect(wsCpLines).toEqual([{ cp: CONTAINER_COREPACK_HOME, cpRo: true }]);
      // R1-14(f): append-only log proves preinstall ran ONCE offline in Phase 2.
      const imdsLines = readFileSync(join(worktree, 'imds-probe.log'), 'utf8')
        .trim()
        .split('\n');
      expect(imdsLines).toEqual(['BLOCKED:ENETUNREACH']);
      // R1-7: root `prepare` also ran ONCE offline in Phase 2.
      const prepareLines = readFileSync(
        join(worktree, 'prepare-probe.log'),
        'utf8',
      )
        .trim()
        .split('\n');
      expect(prepareLines).toEqual(['PREPARE']);
    });

    it('reports bwrap backend and unmountable-baseline note in runTestDelta (R1-12)', () => {
      settingsGuard = isolateOperatorReviewSettings();
      const base = makeTemp('bwrap-delta-report-');
      const tmpDir = join(base, '.qwen', 'tmp');
      const mountableBase = join(tmpDir, 'review-pr-12-base');
      const unmountableBase = join(base, 'local-base');
      mkdirSync(mountableBase, { recursive: true });
      mkdirSync(unmountableBase, { recursive: true });
      const btReportPath = join(base, 'bt.json');
      writeFileSync(
        btReportPath,
        JSON.stringify({
          test: [
            {
              command: 'npm test',
              exitCode: 1,
              seconds: 1,
              timedOut: false,
              output: 'FAIL src/a.test.ts',
            },
          ],
        }),
      );

      vi.stubEnv('QWEN_REVIEW_SANDBOX', 'auto');
      vi.stubEnv('QWEN_REVIEW_SANDBOX_BACKEND', 'bwrap');

      const mountableDelta = runTestDelta({
        report: btReportPath,
        baseline: mountableBase,
        timeout: 30,
        exec: (cmd) => ({
          command: cmd,
          exitCode: 1,
          seconds: 1,
          timedOut: false,
          output: 'FAIL src/a.test.ts',
        }),
      });
      expect(mountableDelta.executionBoundary?.backend).toBe('bwrap');

      const unmountableDelta = runTestDelta({
        report: btReportPath,
        baseline: unmountableBase,
        timeout: 30,
        exec: (cmd) => ({
          command: cmd,
          exitCode: 1,
          seconds: 1,
          timedOut: false,
          output: 'FAIL src/a.test.ts',
        }),
      });
      expect(unmountableDelta.executionBoundary?.backend).toBe('direct');
      expect(unmountableDelta.executionBoundary?.note).toContain(
        'rather than in bwrap',
      );
    });
  },
);
