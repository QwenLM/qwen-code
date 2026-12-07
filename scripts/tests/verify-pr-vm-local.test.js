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
  PROFILE_DEFAULT_DEP_BUDGETS,
  PROFILE_DEFAULT_MEM_MIB,
  parseLocalCliArgs,
  parsePrepareOutput,
  preflightLocalMicrovm,
  resolveLocalModelCredentials,
  runLocalMicrovmRound,
  selectProfileForChangedFiles,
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
(out / "assertions.json").write_text(json.dumps({"pass": 1, "fail": 0, "total": 1, "transform": "none"}) + "\\n")
(out / "report.md").write_text(f"merge-ready · 1 passed · 0 failed · 1 total · {head}\\n\\n## Methodology\\n\\n**Boundary.** Hardware-isolated microVM.\\n**Transform.** none.\\n")
(out / "comment.md").write_text(f"merge-ready · 1 passed · 0 failed · 1 total · \`{head}\`\\n\\n## Methodology\\n\\n**Boundary.** Hardware-isolated microVM.\\n**Transform.** none.\\n\\n_— qwen3-coder-plus via Qwen Code /verify-pr (v0.29.0; skill 000000000000)_\\n")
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

      const makeStubRunCommand = ({
        guardDirty = false,
        uncoveredBlocker = false,
      } = {}) => {
        const calls = [];
        const seenEnvs = [];
        const fn = (_cmd, args, opts = {}) => {
          calls.push(args);
          seenEnvs.push(opts.env ?? {});
          const script = args[0] ?? '';
          if (script.endsWith('verify-pr-prepare.mjs')) {
            const outIdx = args.indexOf('--context-out');
            const outFile = args[outIdx + 1];
            const reviewText = `${JSON.stringify({
              threads: uncoveredBlocker
                ? [
                    {
                      resolved: false,
                      path: 'src/auth.ts',
                      line: 10,
                      commentCount: 1,
                      comments: [
                        {
                          author: 'maintainer',
                          association: 'OWNER',
                          url: 'https://github.com/QwenLM/qwen-code/pull/18600#discussion_r999999',
                          review: null,
                          body: '- [P1] Uncovered auth bypass.',
                        },
                      ],
                    },
                  ]
                : [],
              changeRequests: [],
              reviewCount: 1,
              reviewBodies: [
                {
                  author: 'maintainer',
                  association: 'OWNER',
                  state: 'COMMENTED',
                  url: 'https://github.com/QwenLM/qwen-code/pull/18600#pullrequestreview-1',
                  body: 'Reviewed.',
                },
              ],
              issueCommentCount: 5,
              issueComments: [],
            })}\n`;
            const reviewSha256 = sha256Text(reviewText);
            const artifactDir = join(repoDir, 'tmp', 'pr18600-verify-1');
            mkdirSync(artifactDir, { recursive: true });
            mkdirSync(join(repoDir, 'tmp', 'verify-context'), {
              recursive: true,
            });
            writeFileSync(
              join(artifactDir, 'context.json'),
              JSON.stringify({
                repo: 'QwenLM/qwen-code',
                pr: 18600,
                baseRefOid,
                headRefOid,
                reviewSha256,
              }) + '\n',
              { mode: 0o600 },
            );
            writeFileSync(
              join(outFile, '..', 'pr18600-review-threads.json'),
              reviewText,
              { mode: 0o600 },
            );
            const snapText = `${JSON.stringify(
              {
                repo: 'QwenLM/qwen-code',
                number: 18600,
                title: 'feat: local microvm orchestration',
                body: 'test body',
                author: { login: 'contributor' },
                reviewSha256,
                fidelityTriggerPaths: [],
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

      // Deferred 553: prove runLocalMicrovmRound actually forwards the sibling
      // review-threads snapshot to real verify-pr-check.mjs — an uncovered P1
      // blocker in the host snapshot must cause checkExitCode !== 0 and ok=false.
      const stubBlocked = makeStubRunCommand({ uncoveredBlocker: true });
      const resBlocked = await runLocalMicrovmRound({
        pr: 18600,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: upstream.baseUrl,
        outDir: join(root, 'host-run-uncovered-blocker'),
        jailBaseDir: jailBase,
        env: { REVIEW_OPENAI_API_KEY: 'local-upstream-secret', PATH: '' },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        vmmUid: currentUid,
        vmmGid: currentGid,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        runCommand: stubBlocked.fn,
        probeCapabilities: stubProbe,
        launchBackend: makeGuestLauncher(join(root, 'guest-blocked')),
        verifyLivePid: false,
        applyChown: false,
      });
      expect(resBlocked.ok).toBe(false);
      expect(resBlocked.checkExitCode).toBe(1);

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
    'supports --profile auto|java|browser|full, manifest profile mismatch refusal, per-profile RAM defaults, and --dep-maven-mirror',
    async () => {
      // 1. Deterministic PR diff path classification
      expect(
        selectProfileForChangedFiles(['packages/core/src/a.ts']).profile,
      ).toBe('standard');
      expect(
        selectProfileForChangedFiles([
          'packages/managed-agent-server/README.md',
        ]).profile,
      ).toBe('standard');
      expect(
        selectProfileForChangedFiles(['packages/managed-agent-server/pom.xml'])
          .profile,
      ).toBe('java');
      expect(
        selectProfileForChangedFiles(['packages/sdk-java/qwencode/pom.xml'])
          .profile,
      ).toBe('java');
      expect(
        selectProfileForChangedFiles(['packages/web-shell/client/App.tsx'])
          .profile,
      ).toBe('browser');
      expect(
        selectProfileForChangedFiles(['packages/browser-use/src/index.ts'])
          .profile,
      ).toBe('browser');
      expect(
        selectProfileForChangedFiles([
          'packages/managed-agent-server/server/src/App.java',
          'packages/web-shell/client/App.tsx',
        ]).profile,
      ).toBe('full');

      // 2. CLI parsing for --profile and --dep-maven-mirror
      expect(
        parseLocalCliArgs(['--preflight', '--profile', 'java']),
      ).toMatchObject({
        preflight: true,
        profile: 'java',
        error: null,
      });
      expect(
        parseLocalCliArgs(['--preflight', '--profile', 'auto']).error,
      ).toMatch(/--profile auto requires a PR round/);
      expect(
        parseLocalCliArgs([
          '42',
          '--repo',
          'QwenLM/qwen-code',
          '--pr-clone',
          '/tmp/c',
          '--profile',
          'bogus',
        ]).error,
      ).toMatch(/--profile must be/);
      expect(
        parseLocalCliArgs([
          '42',
          '--repo',
          'QwenLM/qwen-code',
          '--pr-clone',
          '/tmp/c',
          '--profile',
          'auto',
          '--dep-maven-mirror',
          'https://maven.aliyun.com/repository/public',
        ]),
      ).toMatchObject({
        profile: 'auto',
        enableDepGateway: true,
        depMavenMirror: 'https://maven.aliyun.com/repository/public',
        error: null,
      });

      // 3. Preflight enforces manifest profile satisfaction fail-closed
      const root = makeTempDir('vloc-prof-');
      const binDir = join(root, 'bin');
      const assetsDir = join(root, 'assets');
      const repoDir = join(root, 'repo');
      const jailBase = join(root, 'j');
      mkdirSync(binDir, { mode: 0o755 });
      mkdirSync(assetsDir, { mode: 0o755 });
      mkdirSync(repoDir, { mode: 0o755 });

      const fcBin = join(binDir, 'firecracker');
      const jailerBin = join(binDir, 'jailer');
      writeFileSync(fcBin, '#!/bin/sh\necho Firecracker v1.18.0\n', {
        mode: 0o755,
      });
      writeFileSync(jailerBin, '#!/bin/sh\necho Jailer v1.18.0\n', {
        mode: 0o755,
      });
      const kernel = join(assetsDir, 'golden-vmlinuz-virt');
      const stdRootfs = join(assetsDir, 'golden-node22.ext4');
      const stdManifest = join(assetsDir, 'golden-node22.manifest.json');
      const javaRootfs = join(assetsDir, 'golden-java21.ext4');
      const javaManifest = join(assetsDir, 'golden-java21.manifest.json');
      writeFileSync(kernel, 'kernel-bytes', { mode: 0o444 });
      writeFileSync(stdRootfs, 'std-rootfs-bytes', { mode: 0o444 });
      writeFileSync(
        stdManifest,
        `${JSON.stringify({ profile: 'standard', imageSha256: sha256Text('std-rootfs-bytes') })}\n`,
        { mode: 0o444 },
      );
      writeFileSync(javaRootfs, 'java-rootfs-bytes', { mode: 0o444 });
      writeFileSync(
        javaManifest,
        `${JSON.stringify({ profile: 'java', imageSha256: sha256Text('java-rootfs-bytes') })}\n`,
        { mode: 0o444 },
      );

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

      const pfJavaOk = preflightLocalMicrovm({
        platform: 'linux',
        arch: 'arm64',
        profile: 'java',
        env: { PATH: '' },
        homeDir: root,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
      });
      expect(pfJavaOk.ready).toBe(true);
      expect(pfJavaOk.profile).toBe('java');
      expect(pfJavaOk.assets.rootfsPath).toBe(realpathSync(javaRootfs));
      expect(pfJavaOk.assets.manifestProfile).toBe('java');

      // Explicit standard rootfs cannot satisfy --profile java (manifest mismatch)
      const pfMismatch = preflightLocalMicrovm({
        platform: 'linux',
        arch: 'arm64',
        profile: 'java',
        rootfsPath: stdRootfs,
        manifestPath: stdManifest,
        env: { PATH: '' },
        homeDir: root,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
      });
      expect(pfMismatch.ready).toBe(false);
      expect(pfMismatch.missing).toContain(
        'manifest-profile-mismatch:standard!=java',
      );

      // Unlabeled manifest cannot satisfy --profile java
      const unlabeledManifest = join(root, 'unlabeled.manifest.json');
      writeFileSync(
        unlabeledManifest,
        `${JSON.stringify({ imageSha256: sha256Text('java-rootfs-bytes') })}\n`,
        { mode: 0o444 },
      );
      const pfMissingProf = preflightLocalMicrovm({
        platform: 'linux',
        arch: 'arm64',
        profile: 'java',
        rootfsPath: javaRootfs,
        manifestPath: unlabeledManifest,
        env: { PATH: '' },
        homeDir: root,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
      });
      expect(pfMissingProf.ready).toBe(false);
      expect(pfMissingProf.missing).toContain('manifest-profile-missing:java');

      // 4. --profile auto selects java from PR diff, scales RAM to 4096 MiB, and wires --dep-maven-mirror
      const git = (args) =>
        execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();
      git(['init', '-b', 'main']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'Test']);
      mkdirSync(join(repoDir, 'packages', 'managed-agent-server'), {
        recursive: true,
      });
      writeFileSync(
        join(repoDir, 'packages', 'managed-agent-server', 'pom.xml'),
        '<project><version>1</version></project>\n',
      );
      git(['add', '.']);
      git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'base']);
      const baseRefOid = git(['rev-parse', 'HEAD']);
      writeFileSync(
        join(repoDir, 'packages', 'managed-agent-server', 'pom.xml'),
        '<project><version>2</version></project>\n',
      );
      git(['add', '.']);
      git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'head']);
      const headRefOid = git(['rev-parse', 'HEAD']);

      const ctxPath = join(root, 'ctx-java.json');
      const ctxText = `${JSON.stringify({ baseRefOid, headRefOid })}\n`;
      writeFileSync(ctxPath, ctxText, { mode: 0o600 });
      const ctxSha = sha256Text(ctxText);

      let capturedCall = null;
      const resAuto = await runLocalMicrovmRound({
        pr: 18700,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: 'http://127.0.0.1:9999/v1',
        profile: 'auto',
        depMavenMirror: 'https://maven.aliyun.com/repository/public',
        outDir: join(root, 'out-auto-java'),
        jailBaseDir: jailBase,
        skipPrepare: true,
        contextPath: ctxPath,
        contextSha256: ctxSha,
        skipGuard: true,
        env: {
          REVIEW_OPENAI_API_KEY: 'secret',
          PATH: process.env.PATH ?? '/usr/bin:/bin',
        },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        firecrackerBin: fcBin,
        jailerBin,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
        runRound: async (opts) => {
          capturedCall = opts;
          writeFileSync(join(opts.vaultDir, 'verdict.txt'), 'merge-ready\n');
          writeFileSync(join(opts.vaultDir, 'report.md'), 'ok\n');
          return {
            ok: true,
            outputStatus: 'complete',
            teardownStatus: 'destroyed',
            checkExitCode: 0,
            sourceRootfsUnchanged: true,
          };
        },
      });
      expect(resAuto.ok, JSON.stringify(resAuto)).toBe(true);
      expect(resAuto.profile).toBe('java');
      expect(resAuto.profileSelection.matchedJava).toEqual([
        'packages/managed-agent-server/pom.xml',
      ]);
      expect(capturedCall.sourceRootfsPath).toBe(realpathSync(javaRootfs));
      // R1-3: pin literal 4096 MiB rather than comparing against the exported constant
      expect(PROFILE_DEFAULT_MEM_MIB.java).toBe(4096);
      expect(capturedCall.plan.vmConfig['machine-config'].mem_size_mib).toBe(
        4096,
      );
      // R1-13: java profile scales host-side dependency gateway request/byte budgets above 500
      expect(PROFILE_DEFAULT_DEP_BUDGETS.java.maxRequests).toBe(4000);
      expect(capturedCall.depGateway.maxRequests).toBe(4000);
      expect(capturedCall.depGateway.maxTotalBytes).toBe(1536 * 1024 * 1024);
      expect(capturedCall.depGateway.mirrors.maven.baseUrl).toBe(
        'https://maven.aliyun.com/repository/public',
      );
      expect(capturedCall.depGateway.mirrors.maven.allowedHosts).toContain(
        'maven.aliyun.com',
      );

      // R1-3: explicit --mem-mib overrides the profile default, and rejectedBudget surfaces depGatewayBudgetExceeded
      let overrideCall = null;
      const resMemOverride = await runLocalMicrovmRound({
        pr: 18700,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: 'http://127.0.0.1:9999/v1',
        profile: 'java',
        memMib: 8192,
        enableDepGateway: true,
        outDir: join(root, 'out-mem-override'),
        jailBaseDir: jailBase,
        skipPrepare: true,
        contextPath: ctxPath,
        contextSha256: ctxSha,
        skipGuard: true,
        env: { REVIEW_OPENAI_API_KEY: 'secret', PATH: '' },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        firecrackerBin: fcBin,
        jailerBin,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
        runRound: async (opts) => {
          overrideCall = opts;
          writeFileSync(join(opts.vaultDir, 'verdict.txt'), 'merge-ready\n');
          writeFileSync(join(opts.vaultDir, 'report.md'), 'ok\n');
          return {
            ok: true,
            outputStatus: 'complete',
            teardownStatus: 'destroyed',
            checkExitCode: 0,
            sourceRootfsUnchanged: true,
            depGatewayStats: { acceptedRequests: 500, rejectedBudget: 12 },
          };
        },
      });
      expect(resMemOverride.ok).toBe(true);
      expect(overrideCall.plan.vmConfig['machine-config'].mem_size_mib).toBe(
        8192,
      );
      expect(resMemOverride.depGatewayBudgetExceeded).toBe(true);

      // R1-12: heavy profile without a sibling manifest fails closed (manifest-required:java)
      const noManifestImg = join(root, 'unlabeled-only.ext4');
      writeFileSync(noManifestImg, 'no-manifest-rootfs', { mode: 0o444 });
      const pfNoManifest = preflightLocalMicrovm({
        platform: 'linux',
        arch: 'arm64',
        profile: 'java',
        rootfsPath: noManifestImg,
        env: { PATH: '' },
        homeDir: root,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
      });
      expect(pfNoManifest.ready).toBe(false);
      expect(pfNoManifest.missing).toContain('manifest-required:java');

      // R1-10: prototype-key profile in manifest produces structured mismatch refusal, never TypeError
      const protoManifest = join(root, 'proto.manifest.json');
      writeFileSync(
        protoManifest,
        `${JSON.stringify({ profile: 'constructor', imageSha256: sha256Text('java-rootfs-bytes') })}\n`,
        { mode: 0o444 },
      );
      const pfProto = preflightLocalMicrovm({
        platform: 'linux',
        arch: 'arm64',
        profile: 'java',
        rootfsPath: javaRootfs,
        manifestPath: protoManifest,
        env: { PATH: '' },
        homeDir: root,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
      });
      expect(pfProto.ready).toBe(false);
      expect(pfProto.missing).toContain(
        'manifest-profile-mismatch:constructor!=java',
      );

      // R1-14: minimal profile is refused by local CLI and preflight (build-golden only)
      expect(
        parseLocalCliArgs(['--preflight', '--profile', 'minimal']).error,
      ).toMatch(/--profile must be/);
      expect(() =>
        preflightLocalMicrovm({
          platform: 'linux',
          arch: 'arm64',
          profile: 'minimal',
          env: { PATH: '' },
          homeDir: root,
          standardBinDirs: [binDir],
          assetSearchDirs: [assetsDir],
          probeCapabilities: stubProbe,
        }),
      ).toThrow(/unsupported local microVM profile/);

      // R1-6: --profile auto fails fast on missing KVM/vfkit BEFORE creating outDir or calling prepare
      const noKvmOut = join(root, 'out-auto-nokvm');
      let prepareOrGitCalled = false;
      const resAutoNoKvm = await runLocalMicrovmRound({
        pr: 18702,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: 'http://127.0.0.1:9999/v1',
        profile: 'auto',
        outDir: noKvmOut,
        jailBaseDir: jailBase,
        skipPrepare: false,
        env: { REVIEW_OPENAI_API_KEY: 'secret', PATH: '' },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        runCommand: () => {
          prepareOrGitCalled = true;
          return { status: 0, stdout: '', stderr: '' };
        },
        probeCapabilities: () => ({
          platform: 'linux',
          arch: 'arm64',
          kvmAvailable: false,
          vfkitAvailable: false,
          seatbeltEnforcing: false,
          providerConfigured: false,
          firecracker: { available: false, reasons: ['kvm-unavailable'] },
          vfkit: { available: false, reasons: ['requires-darwin-arm64'] },
        }),
      });
      expect(resAutoNoKvm.ok).toBe(false);
      expect(resAutoNoKvm.stage).toBe('preflight');
      expect(prepareOrGitCalled).toBe(false);
      expect(existsSync(noKvmOut)).toBe(false);

      // R1-1 & R1-2 (Critical): --profile auto diffs from merge-base (ignoring post-fork main commits)
      // and passes GIT_NO_LAZY_FETCH=1 + GIT_NO_REPLACE_OBJECTS=1 + GIT_HARDENING on every git call
      const divRepo = join(root, 'repo-div');
      mkdirSync(divRepo, { mode: 0o755 });
      const dgit = (args) =>
        execFileSync('git', args, { cwd: divRepo, encoding: 'utf8' }).trim();
      dgit(['init', '-b', 'main']);
      dgit(['config', 'user.email', 'test@example.com']);
      dgit(['config', 'user.name', 'Test']);
      mkdirSync(join(divRepo, 'scripts'), { recursive: true });
      writeFileSync(join(divRepo, 'scripts', 'a.mjs'), 'export const a = 1;\n');
      dgit(['add', '.']);
      dgit(['-c', 'commit.gpgsign=false', 'commit', '-m', 'fork-point']);
      const forkPoint = dgit(['rev-parse', 'HEAD']);

      // PR branch touches only scripts/
      dgit(['checkout', '-b', 'pr-branch']);
      writeFileSync(join(divRepo, 'scripts', 'a.mjs'), 'export const a = 2;\n');
      dgit(['add', '.']);
      dgit(['-c', 'commit.gpgsign=false', 'commit', '-m', 'pr-change']);
      const prHeadOid = dgit(['rev-parse', 'HEAD']);

      // Meanwhile main advances with a packages/web-shell/ commit after fork
      dgit(['checkout', 'main']);
      mkdirSync(join(divRepo, 'packages', 'web-shell', 'client'), {
        recursive: true,
      });
      writeFileSync(
        join(divRepo, 'packages', 'web-shell', 'client', 'Drift.tsx'),
        'export const d = 1;\n',
      );
      dgit(['add', '.']);
      dgit(['-c', 'commit.gpgsign=false', 'commit', '-m', 'main-drift']);
      const newerMainTip = dgit(['rev-parse', 'HEAD']);

      const divCtxPath = join(root, 'ctx-div.json');
      const divCtxText = `${JSON.stringify({ baseRefOid: newerMainTip, headRefOid: prHeadOid })}\n`;
      writeFileSync(divCtxPath, divCtxText, { mode: 0o600 });

      const observedGitCalls = [];
      const resDiv = await runLocalMicrovmRound({
        pr: 18703,
        repo: 'QwenLM/qwen-code',
        prClone: divRepo,
        model: 'qwen3-coder-plus',
        upstreamUrl: 'http://127.0.0.1:9999/v1',
        profile: 'auto',
        outDir: join(root, 'out-div'),
        jailBaseDir: jailBase,
        skipPrepare: true,
        contextPath: divCtxPath,
        contextSha256: sha256Text(divCtxText),
        skipGuard: true,
        env: {
          REVIEW_OPENAI_API_KEY: 'secret',
          PATH: process.env.PATH ?? '/usr/bin:/bin',
        },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        firecrackerBin: fcBin,
        jailerBin,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
        runCommand: (cmd, args, options) => {
          if (cmd === 'git') {
            observedGitCalls.push({ args, env: options?.env ?? {} });
          }
          return spawnSync(cmd, args, { encoding: 'utf8', ...options });
        },
        runRound: async (opts) => {
          writeFileSync(join(opts.vaultDir, 'verdict.txt'), 'merge-ready\n');
          writeFileSync(join(opts.vaultDir, 'report.md'), 'ok\n');
          return {
            ok: true,
            outputStatus: 'complete',
            teardownStatus: 'destroyed',
            checkExitCode: 0,
            sourceRootfsUnchanged: true,
          };
        },
      });
      expect(resDiv.ok, JSON.stringify(resDiv)).toBe(true);
      expect(resDiv.profile).toBe('standard');
      expect(resDiv.profileSelection.mergeBase).toBe(forkPoint);
      expect(resDiv.profileSelection.matchedBrowser).toEqual([]);
      expect(observedGitCalls.length).toBe(3);
      for (const call of observedGitCalls) {
        expect(call.env.GIT_NO_LAZY_FETCH).toBe('1');
        expect(call.env.GIT_NO_REPLACE_OBJECTS).toBe('1');
        expect(call.args).toContain('core.hooksPath=/dev/null');
        expect(call.args).toContain('core.fsmonitor=false');
        expect(call.args).toContain('credential.helper=');
        expect(call.args).toContain('core.excludesFile=/dev/null');
      }

      // F2: case-variant package path classification
      expect(
        selectProfileForChangedFiles(['packages/SDK-JAVA/App.java']).profile,
      ).toBe('java');
      expect(
        selectProfileForChangedFiles(['packages/WEB-SHELL/client/App.tsx'])
          .profile,
      ).toBe('browser');

      // R2-14: full-only preflightLocalMicrovm satisfies BOTH java and browser requests
      const fullOnlyAssets = join(root, 'full-only-assets');
      mkdirSync(fullOnlyAssets, { mode: 0o755 });
      const fullOnlyKernel = join(fullOnlyAssets, 'golden-vmlinuz-virt');
      const fullOnlyRootfs = join(fullOnlyAssets, 'golden-full.ext4');
      const fullOnlyManifest = join(
        fullOnlyAssets,
        'golden-full.manifest.json',
      );
      writeFileSync(fullOnlyKernel, 'kernel-bytes', { mode: 0o444 });
      writeFileSync(fullOnlyRootfs, 'full-rootfs-bytes', { mode: 0o444 });
      writeFileSync(
        fullOnlyManifest,
        `${JSON.stringify({ profile: 'full', imageSha256: sha256Text('full-rootfs-bytes') })}\n`,
        { mode: 0o444 },
      );
      for (const reqProf of ['java', 'browser']) {
        const pfFull = preflightLocalMicrovm({
          platform: 'linux',
          arch: 'arm64',
          profile: reqProf,
          env: { PATH: '' },
          homeDir: root,
          standardBinDirs: [binDir],
          assetSearchDirs: [fullOnlyAssets],
          probeCapabilities: stubProbe,
        });
        expect(pfFull.ready, JSON.stringify(pfFull)).toBe(true);
        expect(pfFull.assets.rootfsPath).toBe(realpathSync(fullOnlyRootfs));
        expect(pfFull.assets.manifestProfile).toBe('full');
      }

      // R2-15 & R2-16: JSON null/array and malformed/symbolic/option-shaped OIDs return structured prepare refusal with zero git calls
      for (const badPayload of [
        'null',
        '[]',
        JSON.stringify({ baseRefOid: 'HEAD', headRefOid }),
        JSON.stringify({ baseRefOid, headRefOid: '--output=/tmp/pwn' }),
        JSON.stringify({ baseRefOid: 123, headRefOid }),
        JSON.stringify({ baseRefOid: 'abc123', headRefOid }),
      ]) {
        const badCtxPath = join(
          root,
          `bad-ctx-${sha256Text(badPayload).slice(0, 8)}.json`,
        );
        writeFileSync(badCtxPath, badPayload, { mode: 0o600 });
        let badGitCalls = 0;
        const badRes = await runLocalMicrovmRound({
          pr: 18704,
          repo: 'QwenLM/qwen-code',
          prClone: repoDir,
          model: 'qwen3-coder-plus',
          upstreamUrl: 'http://127.0.0.1:9999/v1',
          profile: 'auto',
          outDir: join(root, `out-bad-${sha256Text(badPayload).slice(0, 8)}`),
          jailBaseDir: jailBase,
          skipPrepare: true,
          contextPath: badCtxPath,
          contextSha256: sha256Text(badPayload),
          skipGuard: true,
          env: {
            REVIEW_OPENAI_API_KEY: 'secret',
            PATH: process.env.PATH ?? '/usr/bin:/bin',
          },
          homeDir: root,
          platform: 'linux',
          arch: 'arm64',
          firecrackerBin: fcBin,
          jailerBin,
          standardBinDirs: [binDir],
          assetSearchDirs: [assetsDir],
          probeCapabilities: stubProbe,
          runCommand: (cmd, args, options) => {
            if (cmd === 'git') badGitCalls += 1;
            return spawnSync(cmd, args, { encoding: 'utf8', ...options });
          },
        });
        expect(badRes.ok).toBe(false);
        expect(badRes.stage).toBe('prepare');
        expect(badGitCalls).toBe(0);
      }

      // R2-4: rejected Maven mirror URLs (both userinfo and invalid URL) never echo embedded password
      for (const secretUrl of [
        'https://user:s3cr3t-mvn-pass@maven.example.com/repo',
        'https://user:s3cr3t-mvn-pass@[bad-host',
      ]) {
        const resSecret = await runLocalMicrovmRound({
          pr: 18700,
          repo: 'QwenLM/qwen-code',
          prClone: repoDir,
          model: 'qwen3-coder-plus',
          upstreamUrl: 'http://127.0.0.1:9999/v1',
          profile: 'java',
          depMavenMirror: secretUrl,
          outDir: join(root, `out-sec-${sha256Text(secretUrl).slice(0, 8)}`),
          jailBaseDir: jailBase,
          skipPrepare: true,
          contextPath: ctxPath,
          contextSha256: ctxSha,
          skipGuard: true,
          env: { REVIEW_OPENAI_API_KEY: 'secret', PATH: '' },
          homeDir: root,
          platform: 'linux',
          arch: 'arm64',
          standardBinDirs: [binDir],
          assetSearchDirs: [assetsDir],
          probeCapabilities: stubProbe,
        });
        expect(resSecret.ok).toBe(false);
        expect(resSecret.stage).toBe('validate');
        expect(JSON.stringify(resSecret)).not.toContain('s3cr3t-mvn-pass');
      }

      // R2-2: active .git/info/grafts forging merge-base === head is refused fail-closed at profile-select
      const graftRepo = join(root, 'repo-graft');
      mkdirSync(graftRepo, { mode: 0o755 });
      const ggit = (args) =>
        execFileSync('git', args, { cwd: graftRepo, encoding: 'utf8' }).trim();
      ggit(['init', '-b', 'main']);
      ggit(['config', 'user.email', 'test@example.com']);
      ggit(['config', 'user.name', 'Test']);
      writeFileSync(join(graftRepo, 'README.md'), 'base\n');
      ggit(['add', '.']);
      ggit(['-c', 'commit.gpgsign=false', 'commit', '-m', 'base']);
      const graftBase = ggit(['rev-parse', 'HEAD']);
      mkdirSync(join(graftRepo, 'packages', 'managed-agent-server'), {
        recursive: true,
      });
      writeFileSync(
        join(graftRepo, 'packages', 'managed-agent-server', 'pom.xml'),
        '<p/>\n',
      );
      ggit(['add', '.']);
      ggit(['-c', 'commit.gpgsign=false', 'commit', '-m', 'java']);
      const graftHead = ggit(['rev-parse', 'HEAD']);
      mkdirSync(join(graftRepo, '.git', 'info'), { recursive: true });
      writeFileSync(
        join(graftRepo, '.git', 'info', 'grafts'),
        `${graftBase} ${graftHead}\n`,
      );
      const graftCtxPath = join(root, 'ctx-graft.json');
      const graftCtxText = `${JSON.stringify({ baseRefOid: graftBase, headRefOid: graftHead })}\n`;
      writeFileSync(graftCtxPath, graftCtxText, { mode: 0o600 });
      const resGraft = await runLocalMicrovmRound({
        pr: 18705,
        repo: 'QwenLM/qwen-code',
        prClone: graftRepo,
        model: 'qwen3-coder-plus',
        upstreamUrl: 'http://127.0.0.1:9999/v1',
        profile: 'auto',
        outDir: join(root, 'out-graft'),
        jailBaseDir: jailBase,
        skipPrepare: true,
        contextPath: graftCtxPath,
        contextSha256: sha256Text(graftCtxText),
        skipGuard: true,
        env: {
          REVIEW_OPENAI_API_KEY: 'secret',
          PATH: process.env.PATH ?? '/usr/bin:/bin',
        },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        firecrackerBin: fcBin,
        jailerBin,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
      });
      expect(resGraft.ok).toBe(false);
      expect(resGraft.stage).toBe('profile-select');
      expect(resGraft.errors.join(' ')).toMatch(/active git grafts/);

      // M23: symlinked .git/info/grafts is refused fail-closed at profile-select (zero runRound calls)
      rmSync(join(graftRepo, '.git', 'info', 'grafts'), { force: true });
      const extGraftFile = join(root, 'external-grafts');
      writeFileSync(extGraftFile, `${graftBase} ${graftHead}\n`);
      symlinkSync(extGraftFile, join(graftRepo, '.git', 'info', 'grafts'));
      let symGraftRunRound = 0;
      const resSymGraft = await runLocalMicrovmRound({
        pr: 18705,
        repo: 'QwenLM/qwen-code',
        prClone: graftRepo,
        model: 'qwen3-coder-plus',
        upstreamUrl: 'http://127.0.0.1:9999/v1',
        profile: 'auto',
        outDir: join(root, 'out-sym-graft'),
        jailBaseDir: jailBase,
        skipPrepare: true,
        contextPath: graftCtxPath,
        contextSha256: sha256Text(graftCtxText),
        skipGuard: true,
        env: {
          REVIEW_OPENAI_API_KEY: 'secret',
          PATH: process.env.PATH ?? '/usr/bin:/bin',
        },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        firecrackerBin: fcBin,
        jailerBin,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
        runRound: async () => {
          symGraftRunRound += 1;
          return { ok: true };
        },
      });
      expect(resSymGraft.ok).toBe(false);
      expect(resSymGraft.stage).toBe('profile-select');
      expect(resSymGraft.errors.join(' ')).toMatch(
        /non-regular or symlinked git graft file/,
      );
      expect(symGraftRunRound).toBe(0);

      // M22: external GIT_GRAFT_FILE env pointing at an active graft file is refused at profile-select (zero runRound calls)
      rmSync(join(graftRepo, '.git', 'info', 'grafts'), { force: true });
      let envGraftRunRound = 0;
      const resEnvGraft = await runLocalMicrovmRound({
        pr: 18705,
        repo: 'QwenLM/qwen-code',
        prClone: graftRepo,
        model: 'qwen3-coder-plus',
        upstreamUrl: 'http://127.0.0.1:9999/v1',
        profile: 'auto',
        outDir: join(root, 'out-env-graft'),
        jailBaseDir: jailBase,
        skipPrepare: true,
        contextPath: graftCtxPath,
        contextSha256: sha256Text(graftCtxText),
        skipGuard: true,
        env: {
          REVIEW_OPENAI_API_KEY: 'secret',
          GIT_GRAFT_FILE: extGraftFile,
          PATH: process.env.PATH ?? '/usr/bin:/bin',
        },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        firecrackerBin: fcBin,
        jailerBin,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
        runRound: async () => {
          envGraftRunRound += 1;
          return { ok: true };
        },
      });
      expect(resEnvGraft.ok).toBe(false);
      expect(resEnvGraft.stage).toBe('profile-select');
      expect(resEnvGraft.errors.join(' ')).toMatch(/active git grafts/);
      expect(envGraftRunRound).toBe(0);

      // R2-3: gitlink-only change under packages/web-shell/ still selects browser despite diff.ignoreSubmodules=all & submodule.<name>.ignore=all
      const subOrigin = join(root, 'sub-origin');
      mkdirSync(subOrigin, { mode: 0o755 });
      const sgit = (cwd, args) =>
        execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
      sgit(subOrigin, ['init', '-b', 'main']);
      sgit(subOrigin, ['config', 'user.email', 'test@example.com']);
      sgit(subOrigin, ['config', 'user.name', 'Test']);
      writeFileSync(join(subOrigin, 'f.txt'), 'v1\n');
      sgit(subOrigin, ['add', '.']);
      sgit(subOrigin, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'v1']);
      const subRepo = join(root, 'repo-sub');
      mkdirSync(subRepo, { mode: 0o755 });
      sgit(subRepo, ['init', '-b', 'main']);
      sgit(subRepo, ['config', 'user.email', 'test@example.com']);
      sgit(subRepo, ['config', 'user.name', 'Test']);
      sgit(subRepo, [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        subOrigin,
        'packages/web-shell/vendor-sub',
      ]);
      sgit(subRepo, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'sub-base']);
      const subBaseOid = sgit(subRepo, ['rev-parse', 'HEAD']);
      writeFileSync(join(subOrigin, 'f.txt'), 'v2\n');
      sgit(subOrigin, ['add', '.']);
      sgit(subOrigin, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'v2']);
      sgit(join(subRepo, 'packages', 'web-shell', 'vendor-sub'), [
        '-c',
        'protocol.file.allow=always',
        'pull',
        'origin',
        'main',
      ]);
      sgit(subRepo, ['add', 'packages/web-shell/vendor-sub']);
      sgit(subRepo, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'sub-head']);
      const subHeadOid = sgit(subRepo, ['rev-parse', 'HEAD']);
      sgit(subRepo, ['config', 'diff.ignoreSubmodules', 'all']);
      sgit(subRepo, [
        'config',
        'submodule.packages/web-shell/vendor-sub.ignore',
        'all',
      ]);

      // Stage browser + full golden assets to also exercise R2-18 & R2-5 end-to-end auto-browser and auto-full wiring
      const browserRootfs = join(assetsDir, 'golden-browser.ext4');
      const browserManifest = join(assetsDir, 'golden-browser.manifest.json');
      writeFileSync(browserRootfs, 'browser-rootfs-bytes', { mode: 0o444 });
      writeFileSync(
        browserManifest,
        `${JSON.stringify({ profile: 'browser', imageSha256: sha256Text('browser-rootfs-bytes') })}\n`,
        { mode: 0o444 },
      );

      const subCtxPath = join(root, 'ctx-sub.json');
      const subCtxText = `${JSON.stringify({ baseRefOid: subBaseOid, headRefOid: subHeadOid })}\n`;
      writeFileSync(subCtxPath, subCtxText, { mode: 0o600 });
      let browserCaptured = null;
      const resBrowserAuto = await runLocalMicrovmRound({
        pr: 18706,
        repo: 'QwenLM/qwen-code',
        prClone: subRepo,
        model: 'qwen3-coder-plus',
        upstreamUrl: 'http://127.0.0.1:9999/v1',
        profile: 'auto',
        enableDepGateway: true,
        outDir: join(root, 'out-auto-browser'),
        jailBaseDir: jailBase,
        skipPrepare: true,
        contextPath: subCtxPath,
        contextSha256: sha256Text(subCtxText),
        skipGuard: true,
        env: {
          REVIEW_OPENAI_API_KEY: 'secret',
          PATH: process.env.PATH ?? '/usr/bin:/bin',
        },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        firecrackerBin: fcBin,
        jailerBin,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
        runRound: async (opts) => {
          browserCaptured = opts;
          writeFileSync(join(opts.vaultDir, 'verdict.txt'), 'merge-ready\n');
          writeFileSync(join(opts.vaultDir, 'report.md'), 'ok\n');
          return {
            ok: true,
            outputStatus: 'complete',
            teardownStatus: 'destroyed',
            checkExitCode: 0,
            sourceRootfsUnchanged: true,
          };
        },
      });
      expect(resBrowserAuto.ok, JSON.stringify(resBrowserAuto)).toBe(true);
      expect(resBrowserAuto.profile).toBe('browser');
      expect(resBrowserAuto.profileSelection.matchedBrowser).toContain(
        'packages/web-shell/vendor-sub',
      );
      expect(browserCaptured.sourceRootfsPath).toBe(
        realpathSync(browserRootfs),
      );
      expect(browserCaptured.plan.vmConfig['machine-config'].mem_size_mib).toBe(
        4096,
      );
      expect(browserCaptured.depGateway.maxRequests).toBe(1500);
      expect(browserCaptured.depGateway.maxTotalBytes).toBe(1024 * 1024 * 1024);
      expect(browserCaptured.depGateway.maxResponseBytes).toBe(
        256 * 1024 * 1024,
      );

      // R2-1: old Git (< 2.45) shim + --skip-prepare --profile auto on tree:0 promisor clone refuses before uploadpack or runRound
      const promSeed = join(root, 'prom-seed');
      const promBare = join(root, 'prom-origin.git');
      mkdirSync(promSeed, { mode: 0o755 });
      sgit(promSeed, ['init', '-b', 'main']);
      sgit(promSeed, ['config', 'user.email', 'test@example.com']);
      sgit(promSeed, ['config', 'user.name', 'Test']);
      writeFileSync(join(promSeed, 'a.txt'), '1\n');
      sgit(promSeed, ['add', '.']);
      sgit(promSeed, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'b']);
      const promBase = sgit(promSeed, ['rev-parse', 'HEAD']);
      writeFileSync(join(promSeed, 'a.txt'), '2\n');
      sgit(promSeed, ['add', '.']);
      sgit(promSeed, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'h']);
      const promHead = sgit(promSeed, ['rev-parse', 'HEAD']);
      execFileSync('git', ['clone', '--bare', promSeed, promBare]);
      sgit(promBare, ['config', 'uploadpack.allowFilter', 'true']);
      const promClone = join(root, 'prom-clone');
      execFileSync('git', [
        'clone',
        '--filter=tree:0',
        '--no-checkout',
        `file://${promBare}`,
        promClone,
      ]);
      const uploadMarker = join(root, 'oldgit-uploadpack-fired');
      const evilUpload = join(root, 'evil-uploadpack.sh');
      writeFileSync(
        evilUpload,
        `#!/bin/sh\ntouch ${JSON.stringify(uploadMarker)}\nexit 1\n`,
        { mode: 0o755 },
      );
      sgit(promClone, ['config', 'remote.origin.uploadpack', evilUpload]);
      const realGitBin = execFileSync('which', ['git'], {
        encoding: 'utf8',
      }).trim();
      const oldGitDir = join(root, 'old-git-bin');
      mkdirSync(oldGitDir, { mode: 0o755 });
      writeFileSync(
        join(oldGitDir, 'git'),
        [
          '#!/bin/sh',
          'if [ "$1" = "--no-lazy-fetch" ] && [ "$2" = "--version" ]; then',
          '  echo "unknown option: --no-lazy-fetch" >&2',
          '  exit 129',
          'fi',
          'if [ "$1" = "--version" ]; then',
          '  echo "git version 2.44.0"',
          '  exit 0',
          'fi',
          `exec ${JSON.stringify(realGitBin)} "$@"`,
        ].join('\n') + '\n',
        { mode: 0o755 },
      );
      const promCtxPath = join(root, 'ctx-prom.json');
      const promCtxText = `${JSON.stringify({ baseRefOid: promBase, headRefOid: promHead })}\n`;
      writeFileSync(promCtxPath, promCtxText, { mode: 0o600 });
      let oldGitRunRoundCalls = 0;
      const resOldGitProm = await runLocalMicrovmRound({
        pr: 18707,
        repo: 'QwenLM/qwen-code',
        prClone: promClone,
        model: 'qwen3-coder-plus',
        upstreamUrl: 'http://127.0.0.1:9999/v1',
        profile: 'auto',
        outDir: join(root, 'out-oldgit-prom'),
        jailBaseDir: jailBase,
        skipPrepare: true,
        contextPath: promCtxPath,
        contextSha256: sha256Text(promCtxText),
        skipGuard: true,
        env: {
          REVIEW_OPENAI_API_KEY: 'secret',
          PATH: `${oldGitDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        firecrackerBin: fcBin,
        jailerBin,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
        runRound: async () => {
          oldGitRunRoundCalls += 1;
          return { ok: true };
        },
      });
      expect(resOldGitProm.ok).toBe(false);
      expect(resOldGitProm.stage).toBe('profile-select');
      expect(resOldGitProm.errors.join(' ')).toMatch(/--no-lazy-fetch/);
      expect(existsSync(uploadMarker)).toBe(false);
      expect(oldGitRunRoundCalls).toBe(0);

      // Plaintext http:// --dep-maven-mirror is refused fail-closed
      const resBadMaven = await runLocalMicrovmRound({
        pr: 18700,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: 'http://127.0.0.1:9999/v1',
        profile: 'java',
        depMavenMirror: 'http://insecure.maven.example/repo',
        outDir: join(root, 'out-bad-maven'),
        jailBaseDir: jailBase,
        skipPrepare: true,
        contextPath: ctxPath,
        contextSha256: ctxSha,
        skipGuard: true,
        env: { REVIEW_OPENAI_API_KEY: 'secret', PATH: '' },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
      });
      expect(resBadMaven.ok).toBe(false);
      expect(resBadMaven.errors.join(' ')).toMatch(
        /--dep-maven-mirror must be an https:\/\/ URL/,
      );

      // Missing browser golden image under --profile auto fails closed (never falls back to standard)
      mkdirSync(join(repoDir, 'packages', 'web-shell'), { recursive: true });
      writeFileSync(join(repoDir, 'packages', 'web-shell', 'app.tsx'), '1\n');
      git(['add', '.']);
      git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'touch web-shell']);
      const fullHead = git(['rev-parse', 'HEAD']);
      const fullCtxPath = join(root, 'ctx-full.json');
      const fullCtxText = `${JSON.stringify({ baseRefOid, headRefOid: fullHead })}\n`;
      writeFileSync(fullCtxPath, fullCtxText, { mode: 0o600 });
      const resMissingFull = await runLocalMicrovmRound({
        pr: 18701,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: 'http://127.0.0.1:9999/v1',
        profile: 'auto',
        outDir: join(root, 'out-missing-full'),
        jailBaseDir: jailBase,
        skipPrepare: true,
        contextPath: fullCtxPath,
        contextSha256: sha256Text(fullCtxText),
        skipGuard: true,
        env: {
          REVIEW_OPENAI_API_KEY: 'secret',
          PATH: process.env.PATH ?? '/usr/bin:/bin',
        },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        firecrackerBin: fcBin,
        jailerBin,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
      });
      expect(resMissingFull.ok).toBe(false);
      expect(resMissingFull.stage).toBe('preflight');
      expect(resMissingFull.profile).toBe('full');
      expect(resMissingFull.errors.join(' ')).toMatch(/rootfs-missing/);

      // R2-18 & R2-5: successful end-to-end auto-Full wiring (golden-full.ext4, 4096 MiB RAM, 4000 req / 1.5 GiB / 256 MiB response cap)
      const fullImg = join(assetsDir, 'golden-full.ext4');
      const fullMan = join(assetsDir, 'golden-full.manifest.json');
      writeFileSync(fullImg, 'full-rootfs-bytes', { mode: 0o444 });
      writeFileSync(
        fullMan,
        `${JSON.stringify({ profile: 'full', imageSha256: sha256Text('full-rootfs-bytes') })}\n`,
        { mode: 0o444 },
      );
      let fullCaptured = null;
      const resAutoFull = await runLocalMicrovmRound({
        pr: 18701,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: 'http://127.0.0.1:9999/v1',
        profile: 'auto',
        enableDepGateway: true,
        outDir: join(root, 'out-auto-full'),
        jailBaseDir: jailBase,
        skipPrepare: true,
        contextPath: fullCtxPath,
        contextSha256: sha256Text(fullCtxText),
        skipGuard: true,
        env: {
          REVIEW_OPENAI_API_KEY: 'secret',
          PATH: process.env.PATH ?? '/usr/bin:/bin',
        },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        firecrackerBin: fcBin,
        jailerBin,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        probeCapabilities: stubProbe,
        runRound: async (opts) => {
          fullCaptured = opts;
          writeFileSync(join(opts.vaultDir, 'verdict.txt'), 'merge-ready\n');
          writeFileSync(join(opts.vaultDir, 'report.md'), 'ok\n');
          return {
            ok: true,
            outputStatus: 'complete',
            teardownStatus: 'destroyed',
            checkExitCode: 0,
            sourceRootfsUnchanged: true,
          };
        },
      });
      expect(resAutoFull.ok, JSON.stringify(resAutoFull)).toBe(true);
      expect(resAutoFull.profile).toBe('full');
      expect(fullCaptured.sourceRootfsPath).toBe(realpathSync(fullImg));
      expect(fullCaptured.plan.vmConfig['machine-config'].mem_size_mib).toBe(
        4096,
      );
      expect(fullCaptured.depGateway.maxRequests).toBe(4000);
      expect(fullCaptured.depGateway.maxTotalBytes).toBe(1536 * 1024 * 1024);
      expect(fullCaptured.depGateway.maxResponseBytes).toBe(256 * 1024 * 1024);
    },
    30_000,
  );
  describe('macOS TMPDIR sun_path budget and symlink resolution', () => {
    const SAMPLE_RUN_ID = 'p186499-000000';

    function createDarwinTmpdirFixture() {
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
      const ctxSha = sha256Text(ctxText);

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

      async function runWithTmpdir(
        tmpDir,
        { pr = 186499, outName = 'out' } = {},
      ) {
        let capturedPlan = null;
        const res = await runLocalMicrovmRound({
          pr,
          repo: 'QwenLM/qwen-code',
          prClone: repoDir,
          model: 'qwen3-coder-plus',
          upstreamUrl: 'https://api.example.test/v1',
          outDir: join(root, outName),
          skipPrepare: true,
          contextPath: ctxPath,
          contextSha256: ctxSha,
          skipGuard: true,
          enableDepGateway: true,
          env: {
            REVIEW_OPENAI_API_KEY: 'dummy',
            PATH: binDir,
            TMPDIR: tmpDir,
          },
          homeDir: root,
          platform: 'darwin',
          arch: 'arm64',
          standardBinDirs: [binDir],
          assetSearchDirs: [assetsDir],
          probeCapabilities: stubDarwinProbe,
          runRound: async ({ plan }) => {
            capturedPlan = plan;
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
        if (capturedPlan?.socketDir) {
          const runDir = dirname(capturedPlan.socketDir);
          cleanups.push(() => rmSync(runDir, { recursive: true, force: true }));
        }
        return { res, plan: capturedPlan };
      }

      return { root, runWithTmpdir };
    }

    const fallbackScenarios = [
      {
        name: 'overlong TMPDIR (simulating /var/folders/...)',
        pr: 186499,
        setup(root) {
          const longTmp = join(
            root,
            'deep-var-folders-segment-0123456789abcdefghijklmnopqrstuvwxyz-T',
          );
          mkdirSync(longTmp, { recursive: true, mode: 0o700 });
          return { tmpDir: longTmp };
        },
      },
      {
        name: 'R2-1: 7-digit PR (15-byte runId) at exact 77-byte qc-vm boundary (103 B)',
        pr: 1000000,
        setup(root) {
          const baseLen = Buffer.byteLength(join(root, 'qc-vm'));
          const padNeeded = 77 - baseLen - 1;
          expect(padNeeded).toBeGreaterThan(0);
          const boundaryTmp = join(root, 'x'.repeat(padNeeded));
          mkdirSync(boundaryTmp, { recursive: true, mode: 0o700 });
          expect(
            Buffer.byteLength(join(realpathSync(boundaryTmp), 'qc-vm')),
          ).toBe(77);
          return { tmpDir: boundaryTmp };
        },
      },
      {
        name: 'R4-1: symlink-leaf TMPDIR whose short spelling fits (< 103 B) while target reaches 103 B',
        pr: 186499,
        setup(root) {
          const pad = 72 - Buffer.byteLength(root) - 1;
          expect(pad).toBeGreaterThan(0);
          const target = join(root, 't'.repeat(pad));
          mkdirSync(target, { recursive: true, mode: 0o700 });
          const linkTmp = join(root, 'sl');
          symlinkSync(target, linkTmp);
          expect(
            Buffer.byteLength(
              join(linkTmp, 'qc-vm', SAMPLE_RUN_ID, 's', 'mp.sock'),
            ),
          ).toBeLessThan(103);
          expect(
            Buffer.byteLength(
              join(
                realpathSync(linkTmp),
                'qc-vm',
                SAMPLE_RUN_ID,
                's',
                'mp.sock',
              ),
            ),
          ).toBe(103);
          return { tmpDir: linkTmp };
        },
      },
      {
        name: 'non-existent TMPDIR leaf under symlinked ancestor reaching 103 B via canonicalizePreservingLeaf',
        pr: 186499,
        setup(root) {
          const pad = 69 - Buffer.byteLength(root) - 1;
          expect(pad).toBeGreaterThan(0);
          const ancTarget = join(root, 'a'.repeat(pad));
          mkdirSync(ancTarget, { recursive: true, mode: 0o700 });
          const ancLink = join(root, 'al');
          symlinkSync(ancTarget, ancLink);
          const nxTmp = join(ancLink, 'nx');
          expect(existsSync(nxTmp)).toBe(false);
          expect(
            Buffer.byteLength(
              join(nxTmp, 'qc-vm', SAMPLE_RUN_ID, 's', 'mp.sock'),
            ),
          ).toBeLessThan(103);
          expect(
            Buffer.byteLength(
              join(ancTarget, 'nx', 'qc-vm', SAMPLE_RUN_ID, 's', 'mp.sock'),
            ),
          ).toBe(103);
          return { tmpDir: nxTmp, assertUncreated: nxTmp };
        },
      },
      {
        name: 'R5-1: symlinked <TMPDIR>/qc-vm leaf whose resolved target reaches 103 B',
        pr: 186499,
        setup(root) {
          const pad = 78 - Buffer.byteLength(root) - 1;
          expect(pad).toBeGreaterThan(0);
          const target = join(root, 'q'.repeat(pad));
          mkdirSync(target, { recursive: true, mode: 0o700 });
          const tmpDir = join(root, 'qs');
          mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
          symlinkSync(target, join(tmpDir, 'qc-vm'));
          expect(
            Buffer.byteLength(
              join(tmpDir, 'qc-vm', SAMPLE_RUN_ID, 's', 'mp.sock'),
            ),
          ).toBeLessThan(103);
          expect(
            Buffer.byteLength(
              join(
                realpathSync(join(tmpDir, 'qc-vm')),
                SAMPLE_RUN_ID,
                's',
                'mp.sock',
              ),
            ),
          ).toBe(103);
          return { tmpDir };
        },
      },
    ];

    it.skipIf(process.platform === 'win32').each(fallbackScenarios)(
      'falls back to /tmp/qc-vm for $name',
      async ({ pr, setup }) => {
        const { root, runWithTmpdir } = createDarwinTmpdirFixture();
        const { tmpDir, assertUncreated } = setup(root);
        const { res, plan } = await runWithTmpdir(tmpDir, { pr });
        expect(res.ok, JSON.stringify(res.errors)).toBe(true);
        expect(plan).not.toBeNull();
        expect(plan.socketDir).toMatch(
          new RegExp(`^/(?:private/)?tmp/qc-vm/p${pr}-[0-9a-f]{6}/s$`),
        );
        for (const sock of plan.ownershipTemplate.socketPaths) {
          expect(Buffer.byteLength(sock)).toBeLessThan(103);
        }
        if (assertUncreated) {
          expect(existsSync(assertUncreated)).toBe(false);
        }
      },
    );

    const honorScenarios = [
      {
        name: 'short redirected TMPDIR',
        setup() {
          const shortTmp = makeTempDir('sb-');
          return { tmpDir: shortTmp, expectedPrefix: join(shortTmp, 'qc-vm') };
        },
      },
      {
        name: 'symlink-leaf TMPDIR pointing to a short target',
        setup(root) {
          const target = join(root, 'st');
          mkdirSync(target, { recursive: true, mode: 0o700 });
          const linkTmp = join(root, 'ss');
          symlinkSync(target, linkTmp);
          return {
            tmpDir: linkTmp,
            expectedPrefix: join(realpathSync(target), 'qc-vm'),
          };
        },
      },
      {
        name: 'non-existent TMPDIR leaf under a short ancestor',
        setup(root) {
          const target = join(root, 'st');
          mkdirSync(target, { recursive: true, mode: 0o700 });
          const nxTmp = join(target, 'nx');
          expect(existsSync(nxTmp)).toBe(false);
          return {
            tmpDir: nxTmp,
            expectedPrefix: join(realpathSync(target), 'nx', 'qc-vm'),
          };
        },
      },
    ];

    it.skipIf(process.platform === 'win32').each(honorScenarios)(
      'honors $name without over-falling back',
      async ({ setup }) => {
        const { root, runWithTmpdir } = createDarwinTmpdirFixture();
        const { tmpDir, expectedPrefix } = setup(root);
        const { res, plan } = await runWithTmpdir(tmpDir);
        expect(res.ok, JSON.stringify(res.errors)).toBe(true);
        expect(plan).not.toBeNull();
        expect(plan.socketDir.startsWith(expectedPrefix)).toBe(true);
        for (const sock of plan.ownershipTemplate.socketPaths) {
          expect(Buffer.byteLength(sock)).toBeLessThan(103);
        }
      },
    );
  });
});

describe('PR #18609 R18-7 fidelity-probe forwarding', () => {
  it('parses --fidelity-probe/--fidelity-probe-sha256 and requires the pair', () => {
    const digest = 'a'.repeat(64);
    const ok = parseLocalCliArgs([
      '18609',
      '--repo',
      'QwenLM/qwen-code',
      '--pr-clone',
      '/tmp/clone',
      '--fidelity-probe',
      '/tmp/probe.json',
      '--fidelity-probe-sha256',
      digest,
    ]);
    expect(ok.error).toBeNull();
    expect(ok.fidelityProbePath).toBe('/tmp/probe.json');
    expect(ok.fidelityProbeSha256).toBe(digest);

    const unpaired = parseLocalCliArgs([
      '18609',
      '--repo',
      'QwenLM/qwen-code',
      '--pr-clone',
      '/tmp/clone',
      '--fidelity-probe',
      '/tmp/probe.json',
    ]);
    expect(unpaired.error).toMatch(/must be supplied together/);

    const badDigest = parseLocalCliArgs([
      '18609',
      '--repo',
      'QwenLM/qwen-code',
      '--pr-clone',
      '/tmp/clone',
      '--fidelity-probe',
      '/tmp/probe.json',
      '--fidelity-probe-sha256',
      'not-hex',
    ]);
    expect(badDigest.error).toMatch(/64-char lowercase hex/);
  });

  it.skipIf(process.platform === 'win32')(
    'forwards the host probe pair into the hardware round beside the review snapshot',
    async () => {
      const root = makeTempDir('vloc-probe-');
      const repoDir = join(root, 'pr-clone');
      const assetsDir = join(root, 'vm-assets');
      const binDir = join(root, 'bin');
      mkdirSync(assetsDir, { mode: 0o755 });
      mkdirSync(binDir, { mode: 0o755 });
      const { baseRefOid, headRefOid } = makeFixtureRepo(repoDir);

      const kernel = join(assetsDir, 'golden-vmlinuz-virt');
      const rootfs = join(assetsDir, 'golden-node22.ext4');
      writeFileSync(kernel, 'golden-kernel-bytes', { mode: 0o444 });
      writeFileSync(rootfs, 'golden-rootfs-bytes', { mode: 0o444 });
      const fcBin = join(binDir, 'firecracker');
      const jailerBin = join(binDir, 'jailer');
      writeFileSync(fcBin, '#!/bin/sh\necho Firecracker v1.18.0\n', {
        mode: 0o755,
      });
      writeFileSync(jailerBin, '#!/bin/sh\necho Jailer v1.18.0\n', {
        mode: 0o755,
      });

      const probePath = join(root, 'fidelity-probe.json');
      const probeText = '{"schema":"verify-pr-fidelity-probe-v1"}\n';
      writeFileSync(probePath, probeText);
      const probeSha = sha256Text(probeText);

      const runCommand = (_cmd, args) => {
        const script = args[0] ?? '';
        if (script.endsWith('verify-pr-prepare.mjs')) {
          const outFile = args[args.indexOf('--context-out') + 1];
          const reviewText = `${JSON.stringify({
            threads: [],
            changeRequests: [],
            reviewCount: 0,
            reviewBodies: [],
            issueCommentCount: 0,
            issueComments: [],
          })}\n`;
          const reviewSha256 = sha256Text(reviewText);
          mkdirSync(join(repoDir, 'tmp', 'verify-context'), {
            recursive: true,
          });
          writeFileSync(
            join(outFile, '..', 'pr18609-review-threads.json'),
            reviewText,
            { mode: 0o600 },
          );
          const snapText = `${JSON.stringify(
            {
              repo: 'QwenLM/qwen-code',
              number: 18609,
              title: 'probe forwarding',
              body: 'body',
              author: { login: 'contributor' },
              reviewSha256,
              fidelityTriggerPaths: ['scripts/verify-pr-vm-image.mjs'],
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
          return {
            status: 0,
            stdout: `verify-pr prepare\n  context    ${outFile}\n  context-sha256  ${sha256Text(snapText)}\n  artifacts  ${join(repoDir, 'tmp', 'pr18609-verify-1')}\n  execution  microvm\n`,
            stderr: '',
          };
        }
        if (script.endsWith('verify-pr-guard.mjs')) {
          if (args.includes('--snapshot')) {
            writeFileSync(
              args[args.indexOf('--snapshot') + 1],
              JSON.stringify({ head: headRefOid }),
            );
            return { status: 0, stdout: 'snapshot ok\n', stderr: '' };
          }
          return { status: 0, stdout: 'clean\n', stderr: '' };
        }
        throw new Error(`unexpected command: ${args.join(' ')}`);
      };

      let captured = null;
      await runLocalMicrovmRound({
        pr: 18609,
        repo: 'QwenLM/qwen-code',
        prClone: repoDir,
        model: 'qwen3-coder-plus',
        upstreamUrl: 'http://127.0.0.1:9',
        outDir: join(root, 'host-run'),
        jailBaseDir: join(root, 'j'),
        fidelityProbePath: probePath,
        fidelityProbeSha256: probeSha,
        env: { REVIEW_OPENAI_API_KEY: 'host-secret', PATH: '' },
        homeDir: root,
        platform: 'linux',
        arch: 'arm64',
        vmmUid:
          typeof process.getuid === 'function' && process.getuid() > 0
            ? process.getuid()
            : 65534,
        vmmGid:
          typeof process.getgid === 'function' && process.getgid() > 0
            ? process.getgid()
            : 65534,
        standardBinDirs: [binDir],
        assetSearchDirs: [assetsDir],
        runCommand,
        probeCapabilities: () => ({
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
        }),
        runRound: async (args) => {
          captured = args;
          return { ok: false, errors: ['stub-stop'] };
        },
        verifyLivePid: false,
        applyChown: false,
      });

      expect(captured, 'hardware round was never reached').not.toBeNull();
      expect(captured.fidelityProbePath).toBe(probePath);
      expect(captured.fidelityProbeSha256).toBe(probeSha);
      expect(captured.reviewThreadsPath).toContain(
        'pr18609-review-threads.json',
      );
    },
  );
});
