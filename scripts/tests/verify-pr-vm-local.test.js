/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseLocalCliArgs,
  parsePrepareOutput,
  preflightLocalMicrovm,
  resolveLocalModelCredentials,
  runLocalMicrovmRound,
} from '../verify-pr-vm-local.mjs';

const LOCAL_CLI = fileURLToPath(
  new URL('../verify-pr-vm-local.mjs', import.meta.url),
);
const GUEST_RUNNER_PY = fileURLToPath(
  new URL('../verify-pr-vm-guest-runner.py', import.meta.url),
);
const GUEST_VSOCK_PY = fileURLToPath(
  new URL('../verify-pr-vm-guest-vsock.py', import.meta.url),
);
const GUEST_WORKLOAD_PY = fileURLToPath(
  new URL('../verify-pr-vm-guest-workload.py', import.meta.url),
);

const cleanups = [];

function makeTempDir(prefix = 'vloc-') {
  const base = existsSync('/tmp') ? '/tmp' : tmpdir();
  const dir = realpathSync(mkdtempSync(join(base, prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeFixtureRepo(repoDir) {
  mkdirSync(join(repoDir, '.qwen', 'skills', 'verify-pr'), { recursive: true });
  const git = (args) =>
    execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  writeFileSync(join(repoDir, 'app.txt'), 'base\n');
  writeFileSync(
    join(repoDir, '.qwen', 'skills', 'verify-pr', 'SKILL.md'),
    '# Base Skill\nBASE_LOCAL_TRUSTED\n',
  );
  git(['add', '.']);
  git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'base']);
  const baseRefOid = git(['rev-parse', 'HEAD']);

  writeFileSync(join(repoDir, 'app.txt'), 'head\n');
  git(['add', '.']);
  git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'head']);
  const headRefOid = git(['rev-parse', 'HEAD']);
  return { baseRefOid, headRefOid };
}

async function startFakeUpstream() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ auth: req.headers.authorization, url: req.url });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-local',
          object: 'chat.completion',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' } },
          ],
        }),
      );
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => server.close(() => r())));
  const { port } = server.address();
  return { baseUrl: `http://127.0.0.1:${port}/v1`, seen };
}

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()();
  }
});

describe('verify-pr-vm-local CLI, credentials, and preflight', () => {
  it('parses CLI options and refuses --api-key on argv and invalid flag combinations', () => {
    expect(parseLocalCliArgs(['--preflight'])).toMatchObject({
      preflight: true,
      error: null,
    });
    expect(
      parseLocalCliArgs([
        '42',
        '--repo',
        'QwenLM/qwen-code',
        '--pr-clone',
        '/tmp/clone',
        '--api-key',
        'secret',
      ]).error,
    ).toMatch(/--api-key is refused on CLI argv/);
    expect(
      parseLocalCliArgs([
        '42',
        '--repo',
        'QwenLM/qwen-code',
        '--pr-clone',
        '/tmp/clone',
        '--skip-prepare',
      ]).error,
    ).toMatch(
      /--skip-prepare requires both --context <path> and --context-sha256 <64hex>/,
    );
    expect(
      parseLocalCliArgs([
        '42',
        '--repo',
        'QwenLM/qwen-code',
        '--pr-clone',
        '/tmp/clone',
        '--backend',
        'container',
      ]).error,
    ).toMatch(/--backend must be firecracker \| vfkit/);
    expect(
      parsePrepareOutput(
        'verify-pr prepare\n  context    /tmp/c.json\n  context-sha256  ' +
          'a'.repeat(64) +
          '\n  artifacts  /tmp/art\n  execution  microvm\n',
      ),
    ).toEqual({
      contextPath: '/tmp/c.json',
      contextSha256: 'a'.repeat(64),
      artifactsDir: '/tmp/art',
      execution: 'microvm',
    });
  });

  it.skipIf(process.platform === 'win32')(
    'reads API keys from env or mode-600 file and refuses world-readable or symlinked key files',
    () => {
      const root = makeTempDir('vloc-key-');
      const goodKey = join(root, 'good.key');
      writeFileSync(goodKey, 'file-secret-token\n', { mode: 0o600 });
      chmodSync(goodKey, 0o600);

      const fromEnv = resolveLocalModelCredentials({
        upstreamUrl: 'http://127.0.0.1:8080/v1',
        model: 'qwen3-coder-plus',
        env: { REVIEW_OPENAI_API_KEY: 'env-secret' },
        homeDir: root,
      });
      expect(fromEnv.apiKey).toBe('env-secret');
      expect(fromEnv.apiKeySource).toBe('env:REVIEW_OPENAI_API_KEY');

      const fromFile = resolveLocalModelCredentials({
        upstreamUrl: 'http://127.0.0.1:8080/v1',
        model: 'qwen3-coder-plus',
        apiKeyFile: goodKey,
        env: {},
        homeDir: root,
      });
      expect(fromFile.apiKey).toBe('file-secret-token');

      const looseKey = join(root, 'loose.key');
      writeFileSync(looseKey, 'secret\n', { mode: 0o644 });
      chmodSync(looseKey, 0o644);
      expect(() =>
        resolveLocalModelCredentials({
          upstreamUrl: 'http://127.0.0.1:8080/v1',
          model: 'qwen3-coder-plus',
          apiKeyFile: looseKey,
          env: {},
          homeDir: root,
        }),
      ).toThrow(/mode 0600/);

      const linkKey = join(root, 'link.key');
      symlinkSync(goodKey, linkKey);
      expect(() =>
        resolveLocalModelCredentials({
          upstreamUrl: 'http://127.0.0.1:8080/v1',
          model: 'qwen3-coder-plus',
          apiKeyFile: linkKey,
          env: {},
          homeDir: root,
        }),
      ).toThrow(/symlink/);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'preflight fails closed when hardware backend or golden assets are missing and exits 1 via CLI',
    () => {
      const root = makeTempDir('vloc-pre-');
      const emptyAssets = join(root, 'empty-assets');
      mkdirSync(emptyAssets);

      const pf = preflightLocalMicrovm({
        platform: 'linux',
        arch: 'arm64',
        env: { PATH: '' },
        homeDir: root,
        standardBinDirs: [],
        assetSearchDirs: [emptyAssets],
        probeCapabilities: () => ({
          platform: 'linux',
          arch: 'arm64',
          kvmAvailable: false,
          vfkitAvailable: false,
          seatbeltEnforcing: false,
          providerConfigured: false,
          firecracker: {
            available: false,
            reasons: ['firecracker-binary-missing'],
          },
          vfkit: { available: false, reasons: ['requires-darwin-arm64'] },
        }),
      });
      expect(pf.ready).toBe(false);
      expect(pf.backend).toBeNull();
      expect(pf.missing).toEqual(
        expect.arrayContaining([
          'firecracker:firecracker-binary-missing',
          'kernel-missing',
          'rootfs-missing',
        ]),
      );

      // CLI --preflight exits 1 with JSON output when assets are missing
      const cliRes = spawnSync(
        process.execPath,
        [LOCAL_CLI, '--preflight', '--kernel', join(root, 'missing-kernel')],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: '',
            QWEN_VERIFY_VM_ASSETS_DIR: emptyAssets,
          },
        },
      );
      expect(cliRes.status).toBe(1);
      const parsed = JSON.parse(cliRes.stdout);
      expect(parsed.ready).toBe(false);
    },
  );
});

describe('verify-pr-vm-local end-to-end orchestration', () => {
  it.skipIf(process.platform === 'win32')(
    'chains prepare(--execution microvm) -> guard start -> runHardwareRound -> verify-pr-check -> guard compare, and blocks publish when guard is dirty or host is unready',
    async () => {
      const root = makeTempDir('vloc-e2e-');
      const repoDir = join(root, 'pr-clone');
      const assetsDir = join(root, 'vm-assets');
      const binDir = join(root, 'bin');
      const runOut = join(root, 'host-run');
      const jailBase = join(root, 'j');
      mkdirSync(assetsDir, { mode: 0o755 });
      mkdirSync(binDir, { mode: 0o755 });

      const { baseRefOid, headRefOid } = makeFixtureRepo(repoDir);
      const kernel = join(assetsDir, 'golden-vmlinuz-virt');
      const rootfs = join(assetsDir, 'golden-node22.ext4');
      const manifest = join(assetsDir, 'golden-node22.manifest.json');
      writeFileSync(kernel, 'golden-kernel-bytes', { mode: 0o444 });
      writeFileSync(rootfs, 'golden-rootfs-bytes', { mode: 0o444 });
      writeFileSync(
        manifest,
        `${JSON.stringify({ imageSha256: sha256Text('golden-rootfs-bytes') })}\n`,
        { mode: 0o444 },
      );

      const fcBin = join(binDir, 'firecracker');
      const jailerBin = join(binDir, 'jailer');
      writeFileSync(fcBin, '#!/bin/sh\necho Firecracker v1.18.0\n', {
        mode: 0o755,
      });
      writeFileSync(jailerBin, '#!/bin/sh\necho Jailer v1.18.0\n', {
        mode: 0o755,
      });

      const sysNet = join(root, 'sys-net');
      mkdirSync(join(sysNet, 'lo'), { recursive: true });
      const procMounts = join(root, 'proc-mounts');
      writeFileSync(procMounts, 'tmpfs /work tmpfs rw 0 0\n');
      const urandom = join(root, 'urandom');
      writeFileSync(urandom, '');

      const fakeCli = join(root, 'fake-qwen');
      writeFileSync(
        fakeCli,
        `#!/usr/bin/env python3
import json, os, sys, urllib.request
from pathlib import Path
if sys.argv[1:] == ["--version"]:
    print("0.29.0")
    sys.exit(0)
req = urllib.request.Request(
    os.environ["OPENAI_BASE_URL"].rstrip("/") + "/chat/completions",
    data=json.dumps({"model": os.environ["OPENAI_MODEL"], "messages": [{"role": "user", "content": "hi"}]}).encode("utf-8"),
    headers={"Authorization": "Bearer " + os.environ["OPENAI_API_KEY"], "Content-Type": "application/json"},
    method="POST",
)
with urllib.request.urlopen(req, timeout=10) as resp:
    resp.read()
out = Path(os.environ["QWEN_VERIFY_OUTPUT_DIR"])
out.mkdir(parents=True, exist_ok=True)
head = os.environ["QWEN_VERIFY_HEAD_OID"]
(out / "verdict.txt").write_text("merge-ready\\n")
(out / "assertions.json").write_text(json.dumps({"pass": 1, "fail": 0, "total": 1}) + "\\n")
(out / "report.md").write_text(f"merge-ready · 1 passed · 0 failed · 1 total · {head}\\n\\n## Methodology\\n\\n**Boundary.** Hardware-isolated microVM.\\n")
(out / "comment.md").write_text(f"merge-ready · 1 passed · 0 failed · 1 total · \`{head}\`\\n\\n## Methodology\\n\\n**Boundary.** Hardware-isolated microVM.\\n\\n_— qwen3-coder-plus via Qwen Code /verify-pr (v0.29.0; skill 000000000000)_\\n")
`,
        { mode: 0o755 },
      );
      chmodSync(fakeCli, 0o755);

      const upstream = await startFakeUpstream();
      const currentUid =
        typeof process.getuid === 'function' && process.getuid() > 0
          ? process.getuid()
          : 65534;
      const currentGid =
        typeof process.getgid === 'function' && process.getgid() > 0
          ? process.getgid()
          : 65534;

      const stubProbe = () => ({
        platform: 'linux',
        arch: 'arm64',
        kvmAvailable: true,
        vfkitAvailable: false,
        seatbeltEnforcing: false,
        providerConfigured: false,
        firecracker: {
          available: true,
          firecrackerBin: fcBin,
          firecrackerVersion: 'Firecracker v1.18.0',
          jailerBin,
          jailerVersion: 'Jailer v1.18.0',
          reasons: [],
        },
        vfkit: { available: false, reasons: ['requires-darwin-arm64'] },
      });

      const makeStubRunCommand = ({ guardDirty = false } = {}) => {
        const calls = [];
        const seenEnvs = [];
        const fn = (_cmd, args, opts = {}) => {
          calls.push(args);
          seenEnvs.push(opts.env ?? {});
          const script = args[0] ?? '';
          if (script.endsWith('verify-pr-prepare.mjs')) {
            const outIdx = args.indexOf('--context-out');
            const outFile = args[outIdx + 1];
            const snapText = `${JSON.stringify(
              {
                repo: 'QwenLM/qwen-code',
                number: 18600,
                title: 'feat: local microvm orchestration',
                body: 'test body',
                author: { login: 'contributor' },
                baseRefOid,
                headRefOid,
                commits: [{ oid: headRefOid, messageHeadline: 'head' }],
                trustClassification: {
                  prTrust: 'external',
                  executionClass: 'hardware-isolated',
                  escalationReasons: ['external-or-fork-pr'],
                  headRefOid,
                },
              },
              null,
              2,
            )}\n`;
            writeFileSync(outFile, snapText, { mode: 0o600 });
            const sha = sha256Text(snapText);
            return {
              status: 0,
              stdout: `verify-pr prepare\n  context    ${outFile}\n  context-sha256  ${sha}\n  artifacts  ${join(repoDir, 'tmp', 'pr18600-verify-1')}\n  execution  microvm\n`,
              stderr: '',
            };
          }
          if (script.endsWith('verify-pr-guard.mjs')) {
            if (args.includes('--snapshot')) {
              const snapFile = args[args.indexOf('--snapshot') + 1];
              writeFileSync(snapFile, JSON.stringify({ head: headRefOid }));
              return { status: 0, stdout: 'snapshot ok\n', stderr: '' };
            }
            if (args.includes('--compare')) {
              return guardDirty
                ? { status: 1, stdout: 'dirty: head moved\n', stderr: '' }
                : { status: 0, stdout: 'clean\n', stderr: '' };
            }
          }
          throw new Error(`unexpected command: ${args.join(' ')}`);
        };
        return { fn, calls, seenEnvs };
      };

      const makeGuestLauncher =
        (guestWorkDir) =>
        async ({ collectorSocketPath, inputSocketPath, proxyInfo }) => {
          const child = spawn(
            'python3',
            [
              GUEST_RUNNER_PY,
              '--vsock-script',
              GUEST_VSOCK_PY,
              '--unix-collector',
              collectorSocketPath,
              '--unix-input',
              inputSocketPath,
              '--unix-model',
              proxyInfo.socketPath,
              '--work-dir',
              guestWorkDir,
              '--sys-net-dir',
              sysNet,
              '--proc-mounts',
              procMounts,
              '--urandom-path',
              urandom,
              '--workload',
              GUEST_WORKLOAD_PY,
              '--workload-timeout',
              '30',
            ],
            {
              stdio: 'pipe',
              env: {
                ...process.env,
                QWEN_VERIFY_CLI_BIN: fakeCli,
                QWEN_VERIFY_KEEP_ROOT: '1',
              },
            },
          );
          let stderr = '';
          child.stderr.on('data', (d) => {
            stderr += d.toString('utf8');
          });
          await new Promise((resolveExit, rejectExit) => {
            child.once('error', rejectExit);
            child.once('exit', (code) => {
              if (code === 0) resolveExit();
              else rejectExit(new Error(`guest-runner rc=${code}: ${stderr}`));
            });
          });
          return {
            child,
            workerPid: child.pid,
            supervisorPid: child.pid,
            workerExe: 'python3',
            expectedExeTokens: ['python'],
          };
        };

      // 1. Happy path: prepare(--execution microvm) -> guard start -> microVM -> check -> guard compare(clean)
      const stub1 = makeStubRunCommand({ guardDirty: false });
      const res1 = await runLocalMicrovmRound({
        pr: 18600,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: upstream.baseUrl,
        outDir: runOut,
        jailBaseDir: jailBase,
        env: { REVIEW_OPENAI_API_KEY: 'local-upstream-secret', PATH: '' },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        vmmUid: currentUid,
        vmmGid: currentGid,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        runCommand: stub1.fn,
        probeCapabilities: stubProbe,
        launchBackend: makeGuestLauncher(join(root, 'guest-1')),
        verifyLivePid: false,
        applyChown: false,
      });

      expect(res1.ok, JSON.stringify(res1, null, 2)).toBe(true);
      expect(res1.backend).toBe('firecracker');
      expect(res1.verdict).toBe('merge-ready');
      expect(res1.checkExitCode).toBe(0);
      expect(res1.guardStatus).toBe('clean');
      expect(res1.sourceRootfsUnchanged).toBe(true);
      expect(res1.teardownStatus).toBe('destroyed');
      expect(JSON.parse(readFileSync(res1.boundaryPath, 'utf8')).mode).toBe(
        'microvm',
      );
      // Prepare was invoked with --execution microvm and without REVIEW_OPENAI_API_KEY
      expect(stub1.calls[0]).toContain('--execution');
      expect(stub1.calls[0]).toContain('microvm');
      for (const childEnv of stub1.seenEnvs) {
        expect(childEnv.REVIEW_OPENAI_API_KEY).toBeUndefined();
        expect(childEnv.OPENAI_API_KEY).toBeUndefined();
      }
      // Upstream saw the host-only secret, never leaked to guest
      expect(upstream.seen).toHaveLength(1);
      expect(upstream.seen[0].auth).toBe('Bearer local-upstream-secret');

      // 2. Guard dirty blocks publication (ok=false) while keeping vault artifacts
      const stub2 = makeStubRunCommand({ guardDirty: true });
      const res2 = await runLocalMicrovmRound({
        pr: 18600,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: upstream.baseUrl,
        outDir: join(root, 'host-run-dirty'),
        jailBaseDir: jailBase,
        env: { REVIEW_OPENAI_API_KEY: 'local-upstream-secret', PATH: '' },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        vmmUid: currentUid,
        vmmGid: currentGid,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        runCommand: stub2.fn,
        probeCapabilities: stubProbe,
        launchBackend: makeGuestLauncher(join(root, 'guest-2')),
        verifyLivePid: false,
        applyChown: false,
      });
      expect(res2.ok).toBe(false);
      expect(res2.guardStatus).toBe('dirty');
      expect(res2.checkExitCode).toBe(0);
      expect(res2.errors.join(' ')).toMatch(/PR activity during round/);

      // 3. --skip-prepare refuses context containing executionApproval or mismatched SHA-256
      const badCtxPath = join(root, 'waiver-context.json');
      const badCtxText = `${JSON.stringify({
        baseRefOid,
        headRefOid,
        executionApproval: { mode: 'waived' },
      })}\n`;
      writeFileSync(badCtxPath, badCtxText, { mode: 0o600 });
      const badCtxSha = sha256Text(badCtxText);

      const resBadSha = await runLocalMicrovmRound({
        pr: 18600,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: upstream.baseUrl,
        outDir: join(root, 'host-run-badsha'),
        jailBaseDir: jailBase,
        skipPrepare: true,
        contextPath: badCtxPath,
        contextSha256: '0'.repeat(64),
        skipGuard: true,
        env: { REVIEW_OPENAI_API_KEY: 'local-upstream-secret', PATH: '' },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        vmmUid: currentUid,
        vmmGid: currentGid,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
      });
      expect(resBadSha.ok).toBe(false);
      expect(resBadSha.errors.join(' ')).toMatch(/SHA-256 mismatch/);

      const resWaiverCtx = await runLocalMicrovmRound({
        pr: 18600,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: upstream.baseUrl,
        outDir: join(root, 'host-run-waiver'),
        jailBaseDir: jailBase,
        skipPrepare: true,
        contextPath: badCtxPath,
        contextSha256: badCtxSha,
        skipGuard: true,
        env: { REVIEW_OPENAI_API_KEY: 'local-upstream-secret', PATH: '' },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        vmmUid: currentUid,
        vmmGid: currentGid,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
      });
      expect(resWaiverCtx.ok).toBe(false);
      expect(resWaiverCtx.errors.join(' ')).toMatch(/executionApproval/);

      // 4. --out-dir inside --pr-clone is refused before creating any directory
      const nestedOut = join(repoDir, 'nested-out');
      const resInClone = await runLocalMicrovmRound({
        pr: 18600,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: upstream.baseUrl,
        outDir: nestedOut,
        jailBaseDir: jailBase,
        skipGuard: true,
        env: { REVIEW_OPENAI_API_KEY: 'local-upstream-secret', PATH: '' },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        vmmUid: currentUid,
        vmmGid: currentGid,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
      });
      expect(resInClone.ok).toBe(false);
      expect(resInClone.errors.join(' ')).toMatch(/outside --pr-clone/);
      expect(existsSync(nestedOut)).toBe(false);

      // 5. Tampered golden rootfs fails closed against manifest imageSha256 before launching VM
      chmodSync(manifest, 0o644);
      writeFileSync(
        manifest,
        `${JSON.stringify({ imageSha256: 'f'.repeat(64) })}\n`,
      );
      chmodSync(manifest, 0o444);
      const resBadDigest = await runLocalMicrovmRound({
        pr: 18600,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: upstream.baseUrl,
        outDir: join(root, 'host-run-baddigest'),
        jailBaseDir: jailBase,
        skipGuard: true,
        env: { REVIEW_OPENAI_API_KEY: 'local-upstream-secret', PATH: '' },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        vmmUid: currentUid,
        vmmGid: currentGid,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
      });
      expect(resBadDigest.ok).toBe(false);
      expect(resBadDigest.stage).toBe('preflight');
      expect(resBadDigest.errors.join(' ')).toMatch(
        /golden rootfs SHA-256 mismatch/,
      );

      // 6. --skip-prepare refuses --context inside --pr-clone, and --dep-npm-mirror refuses plaintext http://
      chmodSync(manifest, 0o644);
      writeFileSync(
        manifest,
        `${JSON.stringify({ imageSha256: sha256Text('golden-rootfs-bytes') })}\n`,
      );
      chmodSync(manifest, 0o444);
      const inCloneCtx = join(repoDir, 'forged-ctx.json');
      writeFileSync(inCloneCtx, badCtxText, { mode: 0o600 });
      const resInCloneCtx = await runLocalMicrovmRound({
        pr: 18600,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: upstream.baseUrl,
        outDir: join(root, 'host-run-inclonectx'),
        jailBaseDir: jailBase,
        skipPrepare: true,
        contextPath: inCloneCtx,
        contextSha256: badCtxSha,
        skipGuard: true,
        env: { REVIEW_OPENAI_API_KEY: 'local-upstream-secret', PATH: '' },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        vmmUid: currentUid,
        vmmGid: currentGid,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
      });
      expect(resInCloneCtx.ok).toBe(false);
      expect(resInCloneCtx.errors.join(' ')).toMatch(
        /--context must reside outside --pr-clone/,
      );

      const resHttpMirror = await runLocalMicrovmRound({
        pr: 18600,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: upstream.baseUrl,
        outDir: join(root, 'host-run-httpmirror'),
        jailBaseDir: jailBase,
        skipPrepare: true,
        contextPath: badCtxPath,
        contextSha256: badCtxSha,
        skipGuard: true,
        depNpmMirror: 'http://insecure.mirror.example',
        env: { REVIEW_OPENAI_API_KEY: 'local-upstream-secret', PATH: '' },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        vmmUid: currentUid,
        vmmGid: currentGid,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
      });
      expect(resHttpMirror.ok).toBe(false);
      // Note: badCtxPath has executionApproval, so test with clean context to hit depNpmMirror check
      const cleanCtxPath = join(root, 'clean-ctx.json');
      const cleanCtxText = `${JSON.stringify({ baseRefOid, headRefOid })}\n`;
      writeFileSync(cleanCtxPath, cleanCtxText, { mode: 0o600 });
      const resHttpMirror2 = await runLocalMicrovmRound({
        pr: 18600,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: upstream.baseUrl,
        outDir: join(root, 'host-run-httpmirror2'),
        jailBaseDir: jailBase,
        skipPrepare: true,
        contextPath: cleanCtxPath,
        contextSha256: sha256Text(cleanCtxText),
        skipGuard: true,
        depNpmMirror: 'http://insecure.mirror.example',
        env: { REVIEW_OPENAI_API_KEY: 'local-upstream-secret', PATH: '' },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        vmmUid: currentUid,
        vmmGid: currentGid,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
      });
      expect(resHttpMirror2.ok).toBe(false);
      expect(resHttpMirror2.errors.join(' ')).toMatch(
        /--dep-npm-mirror must be an https:\/\/ URL/,
      );
    },
    30_000,
  );

  it.skipIf(process.platform === 'win32')(
    'honors short redirected TMPDIR on macOS and falls back to /tmp/qc-vm when TMPDIR would exceed macOS 103-byte sun_path limit',
    async () => {
      const root = makeTempDir('vlocal-macjail-');
      const repoDir = join(root, 'repo');
      const { baseRefOid, headRefOid } = makeFixtureRepo(repoDir);
      const assetsDir = join(root, 'assets');
      const binDir = join(root, 'bin');
      mkdirSync(assetsDir, { mode: 0o700 });
      mkdirSync(binDir, { mode: 0o700 });
      writeFileSync(join(assetsDir, 'golden-Image'), 'k', { mode: 0o444 });
      writeFileSync(join(assetsDir, 'golden-rootfs.ext4'), 'r', {
        mode: 0o444,
      });
      writeFileSync(join(assetsDir, 'golden-initramfs.cpio.gz'), 'i', {
        mode: 0o444,
      });
      const vfBin = join(binDir, 'vfkit');
      writeFileSync(vfBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const ctxPath = join(root, 'ctx.json');
      const ctxText = `${JSON.stringify({ baseRefOid, headRefOid })}\n`;
      writeFileSync(ctxPath, ctxText, { mode: 0o600 });

      const stubDarwinProbe = () => ({
        platform: 'darwin',
        arch: 'arm64',
        kvmAvailable: false,
        vfkitAvailable: true,
        seatbeltEnforcing: true,
        providerConfigured: false,
        vfkit: {
          available: true,
          vfkitBin: vfBin,
          vfkitVersion: 'vfkit version: v0.6.4',
          hasVirtualizationEntitlement: true,
          seatbeltBinaryOk: true,
          seatbeltEnforcing: true,
          reasons: [],
        },
      });

      // 1. Overlong TMPDIR (simulating deep /var/folders/... path) falls back to /tmp/qc-vm
      const longTmp = join(
        root,
        'deep-var-folders-segment-0123456789abcdefghijklmnopqrstuvwxyz-T',
      );
      mkdirSync(longTmp, { recursive: true, mode: 0o700 });
      let longPlan = null;
      const resLong = await runLocalMicrovmRound({
        pr: 186499,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: 'https://api.example.test/v1',
        outDir: join(root, 'out-long'),
        skipPrepare: true,
        contextPath: ctxPath,
        contextSha256: sha256Text(ctxText),
        skipGuard: true,
        enableDepGateway: true,
        env: { REVIEW_OPENAI_API_KEY: 'dummy', PATH: binDir, TMPDIR: longTmp },
        homeDir: root,
        platform: 'darwin',
        arch: 'arm64',
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubDarwinProbe,
        runRound: async ({ plan }) => {
          longPlan = plan;
          return {
            ok: true,
            outputStatus: 'complete',
            teardownStatus: 'destroyed',
            checkExitCode: 0,
            sourceRootfsUnchanged: true,
            errors: [],
          };
        },
      });
      expect(resLong.ok, JSON.stringify(resLong.errors)).toBe(true);
      expect(longPlan).not.toBeNull();
      expect(longPlan.socketDir).toMatch(
        /^\/(?:private\/)?tmp\/qc-vm\/p186499-[0-9a-f]{6}\/s$/,
      );
      for (const sock of longPlan.ownershipTemplate.socketPaths) {
        expect(Buffer.byteLength(sock)).toBeLessThan(100);
      }
      rmSync(dirname(longPlan.socketDir), { recursive: true, force: true });

      // 2. Short redirected TMPDIR (e.g. sandboxed temp dir) is honored rather than overridden
      const shortTmp = makeTempDir('sb-');
      let shortPlan = null;
      const resShort = await runLocalMicrovmRound({
        pr: 186499,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: 'https://api.example.test/v1',
        outDir: join(root, 'out-short'),
        skipPrepare: true,
        contextPath: ctxPath,
        contextSha256: sha256Text(ctxText),
        skipGuard: true,
        enableDepGateway: true,
        env: { REVIEW_OPENAI_API_KEY: 'dummy', PATH: binDir, TMPDIR: shortTmp },
        homeDir: root,
        platform: 'darwin',
        arch: 'arm64',
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubDarwinProbe,
        runRound: async ({ plan }) => {
          shortPlan = plan;
          return {
            ok: true,
            outputStatus: 'complete',
            teardownStatus: 'destroyed',
            checkExitCode: 0,
            sourceRootfsUnchanged: true,
            errors: [],
          };
        },
      });
      expect(resShort.ok, JSON.stringify(resShort.errors)).toBe(true);
      expect(shortPlan).not.toBeNull();
      expect(shortPlan.socketDir.startsWith(join(shortTmp, 'qc-vm'))).toBe(
        true,
      );
      for (const sock of shortPlan.ownershipTemplate.socketPaths) {
        expect(Buffer.byteLength(sock)).toBeLessThan(103);
      }
      rmSync(dirname(shortPlan.socketDir), { recursive: true, force: true });

      // 3. R2-1 boundary: 7-digit PR (pr = 1000000, 15-byte runId) with TMPDIR sized so
      // join(realTmp, 'qc-vm') is exactly 77 bytes — a hardcoded 14-byte sample would measure
      // 102 bytes (< 103) and blow up buildVfkitLaunchPlan at 103 bytes, whereas probing with
      // the actual runId cleanly falls back to /tmp/qc-vm.
      const baseLen = Buffer.byteLength(join(root, 'qc-vm'));
      const padNeeded = 77 - baseLen - 1; // -1 for path separator before pad segment
      expect(padNeeded).toBeGreaterThan(0);
      const boundaryTmp = join(root, 'x'.repeat(padNeeded));
      mkdirSync(boundaryTmp, { recursive: true, mode: 0o700 });
      expect(Buffer.byteLength(join(realpathSync(boundaryTmp), 'qc-vm'))).toBe(
        77,
      );
      let boundaryPlan = null;
      const resBoundary = await runLocalMicrovmRound({
        pr: 1000000,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: 'https://api.example.test/v1',
        outDir: join(root, 'out-boundary'),
        skipPrepare: true,
        contextPath: ctxPath,
        contextSha256: sha256Text(ctxText),
        skipGuard: true,
        enableDepGateway: true,
        env: {
          REVIEW_OPENAI_API_KEY: 'dummy',
          PATH: binDir,
          TMPDIR: boundaryTmp,
        },
        homeDir: root,
        platform: 'darwin',
        arch: 'arm64',
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubDarwinProbe,
        runRound: async ({ plan }) => {
          boundaryPlan = plan;
          return {
            ok: true,
            outputStatus: 'complete',
            teardownStatus: 'destroyed',
            checkExitCode: 0,
            sourceRootfsUnchanged: true,
            errors: [],
          };
        },
      });
      expect(resBoundary.ok, JSON.stringify(resBoundary.errors)).toBe(true);
      expect(boundaryPlan).not.toBeNull();
      expect(boundaryPlan.socketDir).toMatch(
        /^\/(?:private\/)?tmp\/qc-vm\/p1000000-[0-9a-f]{6}\/s$/,
      );
      rmSync(dirname(boundaryPlan.socketDir), { recursive: true, force: true });

      // 4. R4-1: TMPDIR itself is a symlink whose short spelling fits (< 103 B)
      // while its resolved target reaches exactly 103 B on macOS sun_path.
      const sampleRunId = 'p186499-000000';
      const longTargetPad = 72 - Buffer.byteLength(root) - 1;
      expect(longTargetPad).toBeGreaterThan(0);
      const longSymlinkTarget = join(root, 't'.repeat(longTargetPad));
      mkdirSync(longSymlinkTarget, { recursive: true, mode: 0o700 });
      const symlinkLeafTmp = join(root, 'sl');
      symlinkSync(longSymlinkTarget, symlinkLeafTmp);
      expect(
        Buffer.byteLength(
          join(symlinkLeafTmp, 'qc-vm', sampleRunId, 's', 'mp.sock'),
        ),
      ).toBeLessThan(103);
      expect(
        Buffer.byteLength(
          join(
            realpathSync(symlinkLeafTmp),
            'qc-vm',
            sampleRunId,
            's',
            'mp.sock',
          ),
        ),
      ).toBe(103);
      let symlinkLeafPlan = null;
      const resSymlinkLeaf = await runLocalMicrovmRound({
        pr: 186499,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: 'https://api.example.test/v1',
        outDir: join(root, 'out-symlink-leaf'),
        skipPrepare: true,
        contextPath: ctxPath,
        contextSha256: sha256Text(ctxText),
        skipGuard: true,
        enableDepGateway: true,
        env: {
          REVIEW_OPENAI_API_KEY: 'dummy',
          PATH: binDir,
          TMPDIR: symlinkLeafTmp,
        },
        homeDir: root,
        platform: 'darwin',
        arch: 'arm64',
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubDarwinProbe,
        runRound: async ({ plan }) => {
          symlinkLeafPlan = plan;
          return {
            ok: true,
            outputStatus: 'complete',
            teardownStatus: 'destroyed',
            checkExitCode: 0,
            sourceRootfsUnchanged: true,
            errors: [],
          };
        },
      });
      expect(resSymlinkLeaf.ok, JSON.stringify(resSymlinkLeaf.errors)).toBe(
        true,
      );
      expect(symlinkLeafPlan).not.toBeNull();
      expect(symlinkLeafPlan.socketDir).toMatch(
        /^\/(?:private\/)?tmp\/qc-vm\/p186499-[0-9a-f]{6}\/s$/,
      );
      for (const sock of symlinkLeafPlan.ownershipTemplate.socketPaths) {
        expect(Buffer.byteLength(sock)).toBeLessThan(103);
      }
      rmSync(dirname(symlinkLeafPlan.socketDir), {
        recursive: true,
        force: true,
      });

      // 4b. Sibling control: symlink-leaf TMPDIR pointing to a short target is honored
      const shortSymlinkTarget = join(root, 'st');
      mkdirSync(shortSymlinkTarget, { recursive: true, mode: 0o700 });
      const shortSymlinkTmp = join(root, 'ss');
      symlinkSync(shortSymlinkTarget, shortSymlinkTmp);
      let shortSymlinkPlan = null;
      const resShortSymlink = await runLocalMicrovmRound({
        pr: 186499,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: 'https://api.example.test/v1',
        outDir: join(root, 'out-short-symlink'),
        skipPrepare: true,
        contextPath: ctxPath,
        contextSha256: sha256Text(ctxText),
        skipGuard: true,
        enableDepGateway: true,
        env: {
          REVIEW_OPENAI_API_KEY: 'dummy',
          PATH: binDir,
          TMPDIR: shortSymlinkTmp,
        },
        homeDir: root,
        platform: 'darwin',
        arch: 'arm64',
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubDarwinProbe,
        runRound: async ({ plan }) => {
          shortSymlinkPlan = plan;
          return {
            ok: true,
            outputStatus: 'complete',
            teardownStatus: 'destroyed',
            checkExitCode: 0,
            sourceRootfsUnchanged: true,
            errors: [],
          };
        },
      });
      expect(resShortSymlink.ok, JSON.stringify(resShortSymlink.errors)).toBe(
        true,
      );
      expect(shortSymlinkPlan).not.toBeNull();
      expect(
        shortSymlinkPlan.socketDir.startsWith(
          join(realpathSync(shortSymlinkTarget), 'qc-vm'),
        ),
      ).toBe(true);
      rmSync(dirname(shortSymlinkPlan.socketDir), {
        recursive: true,
        force: true,
      });

      // 5. Non-existent TMPDIR leaf under a symlinked ancestor whose resolved path
      // reaches exactly 103 B (while the unresolved path fits) still falls back via
      // canonicalizePreservingLeaf in the catch branch.
      const ancPad = 69 - Buffer.byteLength(root) - 1;
      expect(ancPad).toBeGreaterThan(0);
      const ancTarget = join(root, 'a'.repeat(ancPad));
      mkdirSync(ancTarget, { recursive: true, mode: 0o700 });
      const ancLink = join(root, 'al');
      symlinkSync(ancTarget, ancLink);
      const nonExistentUnderSymlinkTmp = join(ancLink, 'nx');
      expect(existsSync(nonExistentUnderSymlinkTmp)).toBe(false);
      expect(
        Buffer.byteLength(
          join(
            nonExistentUnderSymlinkTmp,
            'qc-vm',
            sampleRunId,
            's',
            'mp.sock',
          ),
        ),
      ).toBeLessThan(103);
      expect(
        Buffer.byteLength(
          join(ancTarget, 'nx', 'qc-vm', sampleRunId, 's', 'mp.sock'),
        ),
      ).toBe(103);
      let nxPlan = null;
      const resNx = await runLocalMicrovmRound({
        pr: 186499,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: 'https://api.example.test/v1',
        outDir: join(root, 'out-nx-symlink-anc'),
        skipPrepare: true,
        contextPath: ctxPath,
        contextSha256: sha256Text(ctxText),
        skipGuard: true,
        enableDepGateway: true,
        env: {
          REVIEW_OPENAI_API_KEY: 'dummy',
          PATH: binDir,
          TMPDIR: nonExistentUnderSymlinkTmp,
        },
        homeDir: root,
        platform: 'darwin',
        arch: 'arm64',
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubDarwinProbe,
        runRound: async ({ plan }) => {
          nxPlan = plan;
          return {
            ok: true,
            outputStatus: 'complete',
            teardownStatus: 'destroyed',
            checkExitCode: 0,
            sourceRootfsUnchanged: true,
            errors: [],
          };
        },
      });
      expect(resNx.ok, JSON.stringify(resNx.errors)).toBe(true);
      expect(nxPlan).not.toBeNull();
      expect(nxPlan.socketDir).toMatch(
        /^\/(?:private\/)?tmp\/qc-vm\/p186499-[0-9a-f]{6}\/s$/,
      );
      expect(existsSync(nonExistentUnderSymlinkTmp)).toBe(false);
      rmSync(dirname(nxPlan.socketDir), { recursive: true, force: true });

      // 5b. Sibling control: non-existent leaf under a short ancestor is honored
      const shortNxTmp = join(shortSymlinkTarget, 'nx');
      expect(existsSync(shortNxTmp)).toBe(false);
      let shortNxPlan = null;
      const resShortNx = await runLocalMicrovmRound({
        pr: 186499,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: 'https://api.example.test/v1',
        outDir: join(root, 'out-short-nx'),
        skipPrepare: true,
        contextPath: ctxPath,
        contextSha256: sha256Text(ctxText),
        skipGuard: true,
        enableDepGateway: true,
        env: {
          REVIEW_OPENAI_API_KEY: 'dummy',
          PATH: binDir,
          TMPDIR: shortNxTmp,
        },
        homeDir: root,
        platform: 'darwin',
        arch: 'arm64',
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubDarwinProbe,
        runRound: async ({ plan }) => {
          shortNxPlan = plan;
          return {
            ok: true,
            outputStatus: 'complete',
            teardownStatus: 'destroyed',
            checkExitCode: 0,
            sourceRootfsUnchanged: true,
            errors: [],
          };
        },
      });
      expect(resShortNx.ok, JSON.stringify(resShortNx.errors)).toBe(true);
      expect(shortNxPlan).not.toBeNull();
      expect(
        shortNxPlan.socketDir.startsWith(
          join(realpathSync(shortSymlinkTarget), 'nx', 'qc-vm'),
        ),
      ).toBe(true);
      rmSync(dirname(shortNxPlan.socketDir), { recursive: true, force: true });
    },
  );
});
