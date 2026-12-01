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
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROJECT_ENV_HARDCODED_EXCLUSIONS } from '../../../config/shared-env-keys.js';
import { CONTAINER_HOME } from '../../../utils/container-policy.js';
import {
  BWRAP_RO_PATHS_ENV,
  bwrapCommand,
  findBwrapBinary,
  probeBwrapRuntime,
  resetBwrapProbeCacheForTesting,
  resolveBwrapToolchainMounts,
} from './bwrap-sandbox.js';
import { runBuildTest } from '../build-test.js';
import { isolateOperatorReviewSettings } from './test-utils.js';

const LIVE_BWRAP = probeBwrapRuntime();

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
          fakeHome,
          sshBin,
          qwenBin,
          customQwenBin,
          repoRoot,
          repoScriptsBin,
          gitToolBin,
          '/usr/bin',
        ].join(':'),
        [BWRAP_RO_PATHS_ENV]: [
          extraSdk,
          fakeHome,
          join(fakeHome, '.ssh'),
          customQwenHome,
          customXdgConfig,
          repoRoot,
          '/etc',
          '/tmp',
        ].join(':'),
      },
      fileSourced: () => false,
    });

    // Narrow toolchain mounts kept:
    expect(res.roMounts).toContain(nodeRoot);
    expect(res.roMounts).toContain(localBin);
    expect(res.roMounts).toContain(mavenRoot);
    expect(res.roMounts).toContain(extraSdk);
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
        PATH: `${plantedBin}:/usr/bin`,
        [BWRAP_RO_PATHS_ENV]: plantedExtra,
      },
      fileSourced: (k) => k === 'PATH' || k === BWRAP_RO_PATHS_ENV,
    });

    expect(res.roMounts).not.toContain(join(fakeHome, 'opt', 'planted-tool'));
    expect(res.roMounts).not.toContain(plantedExtra);
    expect(res.sandboxPath).not.toContain(plantedBin);
  });

  it('constructs hardened minimal-rootfs args, per-kind network policy, and credential-free env', () => {
    const base = makeTemp('bwrap-cmd-');
    const tmpDir = join(base, '.qwen', 'tmp');
    const cwd = join(tmpDir, 'review-pr-1');
    mkdirSync(cwd, { recursive: true });

    const hostEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      OPENAI_API_KEY: 'sk-must-not-leak',
      GH_TOKEN: 'ghp_must_not_leak',
      QWEN_HOME: '/secret/qwen',
    };

    const buildSpec = bwrapCommand('npm run build', {
      cwd,
      tmpDir,
      kind: 'build',
      bwrapPath: '/usr/bin/bwrap',
      heapMb: 6144,
      npmNodeOptions: '--require=/w/preload.cjs --max-old-space-size=512',
      hostEnv,
      fileSourced: () => false,
    });

    expect(buildSpec.file).toBe('/usr/bin/bwrap');
    expect(buildSpec.args).toContain('--tmpfs');
    expect(buildSpec.args).toContain('--remount-ro');
    expect(buildSpec.args).toContain('--unshare-user');
    expect(buildSpec.args).toContain('--unshare-pid');
    expect(buildSpec.args).toContain('--unshare-ipc');
    expect(buildSpec.args).toContain('--unshare-uts');
    expect(buildSpec.args).toContain('--unshare-cgroup-try');
    expect(buildSpec.args).toContain('--unshare-net');
    expect(buildSpec.args).toContain('--cap-drop');
    expect(buildSpec.args).toContain('ALL');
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
    expect(buildSpec.args).not.toContain('--ro-bind / /');

    // Env must be an explicit allowlist, free of host credentials.
    expect(buildSpec.env['OPENAI_API_KEY']).toBeUndefined();
    expect(buildSpec.env['GH_TOKEN']).toBeUndefined();
    expect(buildSpec.env['QWEN_HOME']).toBeUndefined();
    expect(buildSpec.env['HOME']).toBe(CONTAINER_HOME);
    expect(buildSpec.env['COREPACK_HOME']).toBe(
      join(tmpDir, '.corepack-cache'),
    );
    expect(buildSpec.env['CI']).toBe('1');
    expect(buildSpec.env['NODE_OPTIONS']).toBe('--max-old-space-size=6144');
    expect(buildSpec.env['npm_config_node_options']).toBe(
      '--require=/w/preload.cjs --max-old-space-size=6144',
    );

    const installSpec = bwrapCommand('npm ci', {
      cwd,
      tmpDir,
      kind: 'install',
      bwrapPath: '/usr/bin/bwrap',
      heapMb: 4096,
      hostEnv,
      fileSourced: () => false,
    });
    expect(installSpec.args).not.toContain('--unshare-net');
    expect(installSpec.env['NODE_OPTIONS']).toBe('--max-old-space-size=4096');

    const testSpec = bwrapCommand('npm test', {
      cwd,
      tmpDir,
      kind: 'test',
      bwrapPath: '/usr/bin/bwrap',
      heapMb: 4096,
      hostEnv,
      fileSourced: () => false,
    });
    expect(testSpec.args).toContain('--unshare-net');
    expect(testSpec.env['NODE_OPTIONS']).toBeUndefined();
    expect(testSpec.env['npm_config_node_options']).toBeUndefined();
  });

  it('probeBwrapRuntime validates platform, trusted PATH, and real namespace probe exit', () => {
    const binDir = makeTemp('bwrap-bin-');
    const fakeBwrap = join(binDir, 'bwrap');
    writeFileSync(fakeBwrap, '#!/bin/sh\nexit 0\n');
    chmodSync(fakeBwrap, 0o755);

    expect(
      findBwrapBinary({ PATH: binDir }, (k) => k === 'PATH'),
    ).toBeUndefined();
    expect(findBwrapBinary({ PATH: '.' }, () => false)).toBeUndefined();
    expect(findBwrapBinary({ PATH: `.:${binDir}` }, () => false)).toBe(
      fakeBwrap,
    );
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
  });
});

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

    it('blocks host secrets, /proc/1/environ & host ancestor /proc, $HOME/.ssh & .qwen, host /tmp residue, and cloud IMDS while keeping 127.0.0.1 loopback', () => {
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

      const secretValue = 'QWEN_BWRAP_SECRET_CANARY_987654321';
      const hostTmpMarker = join(tmpdir(), `bwrap-tmp-leak-${process.pid}.txt`);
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
  out.hostPidVisible = fs.existsSync('/proc/${process.pid}');
  out.sshExists = fs.existsSync(${JSON.stringify(join(fakeHome, '.ssh', 'id_rsa'))});
  out.qwenSettingsExists = fs.existsSync(${JSON.stringify(join(fakeHome, '.qwen', 'settings.json'))});
  out.repoGitExists = fs.existsSync(${JSON.stringify(join(repoRoot, '.git', 'config'))});
  try { fs.writeFileSync('/root-should-fail', 'x'); out.rootRo = false; } catch (e) { out.rootRo = e.code === 'EROFS' || e.code === 'EACCES'; }
  fs.writeFileSync(${JSON.stringify(join(workdir, 'written.txt'))}, 'ok');
  fs.writeFileSync(${JSON.stringify(join(CONTAINER_HOME, 'home.txt'))}, 'ok');
  fs.writeFileSync(${JSON.stringify(hostTmpMarker)}, 'must-stay-inside-tmpfs');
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

      const spec = bwrapCommand(`node ${JSON.stringify(probeScript)}`, {
        cwd: workdir,
        tmpDir,
        kind: 'test',
        bwrapPath: LIVE_BWRAP!,
        hostEnv: {
          ...process.env,
          OPENAI_API_KEY: secretValue,
          GH_TOKEN: secretValue,
          QWEN_BWRAP_SECRET_CANARY: secretValue,
        },
        homeDir: fakeHome,
        fileSourced: () => false,
      });

      const res = spawnSync(spec.file, spec.args, {
        cwd: workdir,
        encoding: 'utf8',
        timeout: 15_000,
        killSignal: 'SIGKILL',
        env: spec.env,
      });
      expect(res.error).toBeUndefined();
      expect(res.status).toBe(0);

      const parsed = JSON.parse(res.stdout) as {
        envHasSecret: boolean;
        home: string;
        hostname: string;
        pid1EnvHasSecret: boolean;
        hostPidVisible: boolean;
        sshExists: boolean;
        qwenSettingsExists: boolean;
        repoGitExists: boolean;
        rootRo: boolean;
        capEffZero: boolean;
        noNewPrivs: boolean;
        aliImds: { ok: boolean; code?: string };
        awsImds: { ok: boolean; code?: string };
        loopback: string;
      };

      expect(parsed.envHasSecret).toBe(false);
      expect(parsed.pid1EnvHasSecret).toBe(false);
      expect(parsed.hostPidVisible).toBe(false);
      expect(parsed.sshExists).toBe(false);
      expect(parsed.qwenSettingsExists).toBe(false);
      expect(parsed.repoGitExists).toBe(false);
      expect(parsed.rootRo).toBe(true);
      expect(parsed.capEffZero).toBe(true);
      expect(parsed.noNewPrivs).toBe(true);
      expect(parsed.home).toBe(CONTAINER_HOME);
      expect(parsed.hostname).toBe('qwen-review-sandbox');
      expect(parsed.aliImds.ok).toBe(false);
      expect(parsed.awsImds.ok).toBe(false);
      expect(parsed.loopback).toBe('pong');

      // Workdir write persisted inside tmpDir, while `/tmp` write stayed in ephemeral tmpfs.
      expect(existsSync(join(workdir, 'written.txt'))).toBe(true);
      expect(existsSync(hostTmpMarker)).toBe(false);
    });

    it('reaps TERM-immune background grandchildren via kernel PID namespace on SIGKILL timeout', () => {
      const base = makeTemp('bwrap-live-reap-');
      const tmpDir = join(base, '.qwen', 'tmp');
      const workdir = join(tmpDir, 'review-pr-reap');
      mkdirSync(workdir, { recursive: true });

      const canary = `qwen_bwrap_reap_canary_${process.pid}_${Date.now()}`;
      const spec = bwrapCommand(
        `trap '' TERM; (trap '' TERM; exec -a ${canary} sleep 300) & sleep 300`,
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
        timeout: 600,
        killSignal: 'SIGKILL',
        env: spec.env,
      });
      expect(res.status).toBeNull();
      expect(res.signal).toBe('SIGKILL');

      const ps = spawnSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8' });
      const survivors = String(ps.stdout ?? '')
        .split('\n')
        .filter((line) => line.includes(canary));
      expect(survivors).toEqual([]);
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
      expect(forkReport.executionBoundary).toMatchObject({
        policy: 'tiered',
        prTrust: 'external',
        executionClass: 'hardware-isolated',
        backend: 'refused',
      });
    });

    it('isolates preinstall/postinstall scripts offline during two-phase bwrap install, blocking cloud IMDS (PR #16801)', () => {
      settingsGuard = isolateOperatorReviewSettings();
      const base = makeTemp('bwrap-e2e-twophase-');
      const tmpDir = join(base, '.qwen', 'tmp');
      const worktree = join(tmpDir, 'review-pr-16801-install');
      const localDep = join(worktree, 'local-dep');
      mkdirSync(join(worktree, 'src'), { recursive: true });
      mkdirSync(localDep, { recursive: true });

      writeFileSync(
        join(localDep, 'package.json'),
        JSON.stringify({ name: 'local-dep', version: '1.0.0' }),
      );
      writeFileSync(join(localDep, 'index.js'), 'module.exports = 42;\n');
      writeFileSync(
        join(worktree, 'package.json'),
        JSON.stringify({
          name: 'twophase-imds-fixture',
          version: '1.0.0',
          private: true,
          dependencies: { 'local-dep': 'file:./local-dep' },
          scripts: {
            preinstall:
              "node -e \"const http=require('node:http'),fs=require('node:fs');const r=http.get('http://100.100.100.200/latest/meta-data/',{timeout:600},res=>{fs.writeFileSync('imds-probe.txt','REACHED:'+res.statusCode);res.resume();});r.on('error',e=>fs.writeFileSync('imds-probe.txt','BLOCKED:'+(e.code||e.message)));r.on('timeout',()=>{r.destroy();fs.writeFileSync('imds-probe.txt','TIMEOUT');});\"",
            postinstall:
              "node -e \"require('node:fs').writeFileSync('postinstall-ok.txt','RAN')\"",
            build:
              "node -e \"if(require('local-dep')!==42)process.exit(1);require('node:fs').writeFileSync('built.txt','OK')\"",
            test: 'node -e "console.log(\'1 passed\')"',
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
              dependencies: { 'local-dep': 'file:local-dep' },
            },
            'local-dep': {
              version: '1.0.0',
            },
            'node_modules/local-dep': {
              resolved: 'local-dep',
              link: true,
            },
          },
        }),
      );
      writeFileSync(join(worktree, 'src', 'a.ts'), 'export const a = 1;\n');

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
          files: [{ path: 'src/a.ts', added: 1, deleted: 0, mode: '100644' }],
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
        'npm ci --no-audit --no-fund --ignore-scripts && npm rebuild --no-audit --no-fund',
      );
      expect(existsSync(join(worktree, 'postinstall-ok.txt'))).toBe(true);
      expect(existsSync(join(worktree, 'built.txt'))).toBe(true);
      // Preinstall ran ONLY in offline Phase 2, so cloud IMDS was unreachable.
      expect(readFileSync(join(worktree, 'imds-probe.txt'), 'utf8')).toBe(
        'BLOCKED:ENETUNREACH',
      );
    });
  },
);
