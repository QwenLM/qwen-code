/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildFirecrackerLaunchPlan,
  runHardwareRound,
} from '../verify-pr-vm-runner.mjs';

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

function makeTempDir(prefix = 'vgw-') {
  const base = existsSync('/tmp') ? '/tmp' : tmpdir();
  const dir = realpathSync(mkdtempSync(join(base, prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeFixtureRepo(repoDir, { includeBaseQwen = true } = {}) {
  mkdirSync(repoDir, { recursive: true });
  const git = (args) =>
    execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);

  const baseSkillText = '# Base Trusted Verify Skill\nBASE_TRUSTED_SKILL\n';
  writeFileSync(join(repoDir, 'app.txt'), 'base-v1\n');
  if (includeBaseQwen) {
    mkdirSync(join(repoDir, '.qwen', 'skills', 'verify-pr'), {
      recursive: true,
    });
    writeFileSync(
      join(repoDir, '.qwen', 'skills', 'verify-pr', 'SKILL.md'),
      baseSkillText,
    );
  }
  git(['add', '.']);
  git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'base commit']);
  const baseRefOid = git(['rev-parse', 'HEAD']);

  writeFileSync(join(repoDir, 'app.txt'), 'head-v2\n');
  // PR maliciously tampers with or introduces `.qwen/skills/verify-pr/SKILL.md`.
  mkdirSync(join(repoDir, '.qwen', 'skills', 'verify-pr'), {
    recursive: true,
  });
  writeFileSync(
    join(repoDir, '.qwen', 'skills', 'verify-pr', 'SKILL.md'),
    '# Evil PR Tampered Skill\nEVIL_PR_SKILL\n',
  );
  git(['add', '.']);
  git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'pr head commit']);
  const headRefOid = git(['rev-parse', 'HEAD']);
  return {
    baseRefOid,
    headRefOid,
    baseSkillSha12: includeBaseQwen
      ? sha256Text(baseSkillText).slice(0, 12)
      : null,
  };
}

function makeHostContext(dir, baseRefOid, headRefOid) {
  const reviewThreadsPath = join(dir, 'review-threads.json');
  const reviewText = `${JSON.stringify({ threads: [], changeRequests: [], reviewCount: 0, reviewBodies: [], issueCommentCount: 0, issueComments: [] })}\n`;
  writeFileSync(reviewThreadsPath, reviewText, { mode: 0o600 });
  const ctx = {
    repo: 'QwenLM/qwen-code',
    number: 18590,
    reviewSha256: sha256Text(reviewText),
    fidelityTriggerPaths: [],
    title: 'feat(verify-pr): test guest workload',
    body: 'PR body text for verification',
    author: { login: 'external-contributor' },
    commits: [{ oid: headRefOid, messageHeadline: 'pr head commit' }],
    baseRefOid,
    headRefOid,
    trustClassification: {
      prTrust: 'external',
      executionClass: 'hardware-isolated',
      escalationReasons: ['external-or-fork-pr'],
      evaluatedAtHead: headRefOid,
    },
    hostOnlySecretPath: '/root/.ssh/id_ed25519',
  };
  const text = `${JSON.stringify(ctx, null, 2)}\n`;
  const path = join(dir, 'context.json');
  writeFileSync(path, text, { mode: 0o600 });
  return { path, sha256: sha256Text(text), reviewThreadsPath };
}

async function startFakeOpenAiServer() {
  const seenRequests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seenRequests.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' } },
          ],
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    seenRequests,
  };
}

function createFakeIsolationFixtures(root) {
  const sysNet = join(root, 'sys-net');
  mkdirSync(join(sysNet, 'lo'), { recursive: true });
  const procMounts = join(root, 'proc-mounts');
  writeFileSync(procMounts, 'tmpfs /work tmpfs rw 0 0\n');
  const urandom = join(root, 'urandom');
  writeFileSync(urandom, '');
  return { sysNet, procMounts, urandom };
}

function makePlan(root, runId) {
  const currentUid =
    typeof process.getuid === 'function' && process.getuid() > 0
      ? process.getuid()
      : 65534;
  const currentGid =
    typeof process.getgid === 'function' && process.getgid() > 0
      ? process.getgid()
      : 65534;
  return buildFirecrackerLaunchPlan({
    runId,
    jailBaseDir: join(root, 'j'),
    firecrackerBin: '/opt/firecracker',
    jailerBin: '/opt/jailer',
    vmmUid: currentUid,
    vmmGid: currentGid,
    vsockPort: 52,
    inputVsockPort: 53,
    modelVsockPort: 54,
  });
}

function makeGoldenStubs(root) {
  const kernel = join(root, 'golden-vmlinuz');
  const rootfs = join(root, 'golden-rootfs.ext4');
  writeFileSync(kernel, 'kernel-bytes', { mode: 0o444 });
  writeFileSync(rootfs, 'rootfs-bytes', { mode: 0o444 });
  return { kernel, rootfs };
}

function makeWorkloadLauncher({
  guestWorkDir,
  sysNet,
  procMounts,
  urandom,
  fakeCliPath,
  extraEnv = {},
  workloadTimeout = 30,
  expectZeroExit = true,
}) {
  return async ({ collectorSocketPath, inputSocketPath, proxyInfo }) => {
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
        String(workloadTimeout),
      ],
      {
        stdio: 'pipe',
        env: {
          ...process.env,
          QWEN_VERIFY_CLI_BIN: fakeCliPath,
          QWEN_VERIFY_KEEP_ROOT: '1',
          ...extraEnv,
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
        if (!expectZeroExit || code === 0) resolveExit();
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
}

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()();
  }
});

describe('verify-pr-vm-guest-workload end-to-end', () => {
  it.skipIf(process.platform === 'win32')(
    'pins base .qwen, delivers whitelisted prContext + model, relays loopback model calls, sanitizes ANSI/control bytes, drops authority/symlink/bad files, and passes verify-pr-check',
    async () => {
      const root = makeTempDir('vgw-ok-');
      const repoDir = join(root, 'src-repo');
      const launcherDir = join(root, 'launcher');
      const vaultDir = join(root, 'vault');
      const guestWork = join(root, 'guest-work');
      mkdirSync(launcherDir, { mode: 0o700 });
      mkdirSync(vaultDir, { mode: 0o700 });

      const { baseRefOid, headRefOid, baseSkillSha12 } = makeFixtureRepo(
        repoDir,
        { includeBaseQwen: true },
      );
      const { path: contextPath, sha256: contextSha256 } = makeHostContext(
        root,
        baseRefOid,
        headRefOid,
      );
      const { sysNet, procMounts, urandom } = createFakeIsolationFixtures(root);
      const upstream = await startFakeOpenAiServer();

      const observedFile = join(root, 'observed-cli.json');
      const fakeCli = join(root, 'fake-qwen');
      writeFileSync(
        fakeCli,
        `#!/usr/bin/env python3
import json, os, sys, urllib.request
from pathlib import Path

if sys.argv[1:] == ["--version"]:
    print("qwen-code \\x1b[32m0.29.0-test\\x1b[0m")
    sys.exit(0)

ctx_path = Path(os.environ["QWEN_VERIFY_CONTEXT"])
ctx_data = json.loads(ctx_path.read_text(encoding="utf-8"))
prev_path = ctx_path.parent / "previous-report.md"
settings_path = Path(os.environ["QWEN_HOME"]) / "settings.json"
settings_data = json.loads(settings_path.read_text(encoding="utf-8"))
skill_text = (Path(os.environ["QWEN_VERIFY_WORKSPACE"]) / ".qwen/skills/verify-pr/SKILL.md").read_text(encoding="utf-8")

# Exercise the loopback model-bridge -> host model-proxy -> upstream path.
req = urllib.request.Request(
    os.environ["OPENAI_BASE_URL"].rstrip("/") + "/chat/completions",
    data=json.dumps({"model": os.environ["OPENAI_MODEL"], "messages": [{"role": "user", "content": "ping"}]}).encode("utf-8"),
    headers={
        "Authorization": "Bearer " + os.environ["OPENAI_API_KEY"],
        "Content-Type": "application/json",
    },
    method="POST",
)
with urllib.request.urlopen(req, timeout=10) as resp:
    proxy_status = resp.status
    resp.read()

Path(${JSON.stringify(observedFile)}).write_text(json.dumps({
    "argv": sys.argv[1:],
    "model": os.environ.get("OPENAI_MODEL"),
    "baseUrl": os.environ.get("OPENAI_BASE_URL"),
    "ghToken": os.environ.get("GH_TOKEN"),
    "githubToken": os.environ.get("GITHUB_TOKEN"),
    "ctxKeys": sorted(ctx_data.keys()),
    "ctxTitle": ctx_data.get("title"),
    "prevReportExists": prev_path.is_file(),
    "prevReport": prev_path.read_text(encoding="utf-8") if prev_path.is_file() else None,
    "settings": settings_data,
    "skillText": skill_text,
    "proxyStatus": proxy_status,
}, indent=2), encoding="utf-8")

round_dir = Path(os.environ["QWEN_VERIFY_WORKSPACE"]) / "tmp" / "pr18590-verify-20261128"
(round_dir / "evidence").mkdir(parents=True, exist_ok=True)
(round_dir / "logs").mkdir(parents=True, exist_ok=True)

head_oid = os.environ["QWEN_VERIFY_HEAD_OID"]
(round_dir / "verdict.txt").write_text("merge-ready\\n", encoding="utf-8")
(round_dir / "assertions.json").write_text(json.dumps({"pass": 2, "fail": 0, "total": 2, "transform": "none"}) + "\\n", encoding="utf-8")
(round_dir / "report.md").write_text(
    "\\x1b[32mmerge-ready\\x1b[0m · 2 passed · 0 failed · 2 total · " + head_oid + "\\n\\n"
    "## Methodology\\n\\n"
    "**Boundary.** Hardware-isolated microVM with loopback model proxy.\\n"
    "**Transform.** none.\\n",
    encoding="utf-8",
)
(round_dir / "comment.md").write_text(
    "merge-ready (2/2 assertions passed for \`" + head_oid + "\`)\\n\\n"
    "_— qwen3-coder-plus via Qwen Code /verify-pr (0.29.0-test; skill 000000000000)_\\n",
    encoding="utf-8",
)
# Valid 1x1 PNG with planted tEXt + zTXt + trailing-byte token leaks (must be stripped, keeping valid PNG)
import struct, zlib
def _png_chunk(ctype, cdata):
    return struct.pack(">I", len(cdata)) + ctype + cdata + struct.pack(">I", zlib.crc32(ctype + cdata) & 0xFFFFFFFF)
_ihdr = _png_chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
_idat = _png_chunk(b"IDAT", zlib.compress(b"\\x00\\x00\\x00\\x00"))
_tok = os.environ["OPENAI_API_KEY"].encode("utf-8")
_text = _png_chunk(b"tEXt", b"Comment\\x00leak=" + _tok)
_ztxt = _png_chunk(b"zTXt", b"Secret\\x00\\x00" + zlib.compress(b"zleak=" + _tok))
_iend = _png_chunk(b"IEND", b"")
(round_dir / "evidence" / "01-ab-proof.png").write_bytes(
    b"\\x89PNG\\r\\n\\x1a\\n" + _ihdr + _text + _ztxt + _idat + _iend + b"TRAILING_" + _tok
)
(round_dir / "evidence" / "02-fake.png").write_bytes(b"NOT_A_PNG_AT_ALL")
(round_dir / "evidence" / "03-magic-only.png").write_bytes(b"\\x89PNG\\r\\n\\x1a\\n" + b"\\x00" * 16)
# Valid log with ANSI escape codes + hostile authority/unknown/symlink files
(round_dir / "logs" / "harness.log").write_text("\\x1b[31mred\\x1b[0m\\x07 clean line\\n", encoding="utf-8")
(round_dir / "boundary.json").write_text('{"mode":"waived"}\\n', encoding="utf-8")
(round_dir / "execution-record.json").write_text('{"forged":true}\\n', encoding="utf-8")
(round_dir / "extra-unknown.txt").write_text("drop-me\\n", encoding="utf-8")
os.symlink("/etc/passwd", round_dir / "logs" / "leak.log")

print("\\x1b[36mstream-json line\\x1b[0m " + ("A" * 1024))
sys.stderr.write("\\x1b[33mwarn\\x1b[0m stderr diag\\n")
`,
        { mode: 0o755 },
      );
      chmodSync(fakeCli, 0o755);

      const { kernel, rootfs } = makeGoldenStubs(root);
      const plan = makePlan(root, 'gw-ok-01');

      const res = await runHardwareRound({
        contextPath,
        contextSha256,
        launcherDir,
        vaultDir,
        approvedRoots: [root],
        backendVersion: 'firecracker-test',
        platform: 'linux-arm64',
        sourceKernelPath: kernel,
        sourceRootfsPath: rootfs,
        stageAssets: true,
        applyChown: false,
        plan,
        runChecker: true,
        verifyLivePid: false,
        roundInput: {
          repoDir,
          baseRefOid,
          headRefOid,
          includePrContext: true,
          previousReport: '# Prior round report\nPrior findings list.\n',
        },
        modelProxy: {
          baseUrl: upstream.baseUrl,
          apiKey: 'real-upstream-secret-never-in-guest',
          model: 'qwen3-coder-plus',
          maxRequests: 4,
        },
        launchBackend: makeWorkloadLauncher({
          guestWorkDir: guestWork,
          sysNet,
          procMounts,
          urandom,
          fakeCliPath: fakeCli,
        }),
      });

      expect(res.ok, JSON.stringify(res, null, 2)).toBe(true);
      expect(res.checkExitCode).toBe(0);
      expect(res.outputStatus).toBe('complete');
      expect(res.teardownStatus).toBe('destroyed');

      const observed = JSON.parse(readFileSync(observedFile, 'utf8'));
      expect(observed.argv).toContain('--auth-type');
      expect(observed.argv).toContain('openai');
      expect(observed.argv).toContain('--approval-mode');
      expect(observed.argv).toContain('yolo');
      expect(observed.argv).toContain('--model');
      expect(observed.argv).toContain('qwen3-coder-plus');
      expect(observed.model).toBe('qwen3-coder-plus');
      expect(observed.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
      expect(observed.ghToken).toBe('');
      expect(observed.githubToken).toBe('');
      expect(observed.proxyStatus).toBe(200);
      // Host-only fields must never enter pr.json
      expect(observed.ctxKeys).not.toContain('trustClassification');
      expect(observed.ctxKeys).not.toContain('hostOnlySecretPath');
      expect(observed.ctxTitle).toBe('feat(verify-pr): test guest workload');
      expect(observed.prevReportExists).toBe(true);
      expect(observed.prevReport).toContain('Prior round report');
      expect(observed.settings.model.name).toBe('qwen3-coder-plus');
      expect(observed.settings.modelProviders.openai[0].baseUrl).toBe(
        observed.baseUrl,
      );
      // Base-pinned skill MUST win over PR head tamper
      expect(observed.skillText).toContain('BASE_TRUSTED_SKILL');
      expect(observed.skillText).not.toContain('EVIL_PR_SKILL');

      // Upstream saw the real API key injected by host proxy, never the guest token
      expect(upstream.seenRequests).toHaveLength(1);
      expect(upstream.seenRequests[0].auth).toBe(
        'Bearer real-upstream-secret-never-in-guest',
      );

      // Host authority boundary.json is mode: microvm, NOT agent's forged waived file
      const boundary = JSON.parse(
        readFileSync(join(vaultDir, 'boundary.json'), 'utf8'),
      );
      expect(boundary.mode).toBe('microvm');

      // Sanitized text + allowed files vs dropped hostile files
      const reportMd = readFileSync(join(vaultDir, 'report.md'), 'utf8');
      expect(reportMd).toContain('merge-ready · 2 passed');
      expect(reportMd).not.toContain('\x1b');
      const harnessLog = readFileSync(
        join(vaultDir, 'logs', 'harness.log'),
        'utf8',
      );
      expect(harnessLog).toBe('red clean line\n');
      expect(existsSync(join(vaultDir, 'evidence', '01-ab-proof.png'))).toBe(
        true,
      );
      const collectedPng = readFileSync(
        join(vaultDir, 'evidence', '01-ab-proof.png'),
      );
      expect(collectedPng.includes(Buffer.from('tEXt'))).toBe(false);
      expect(collectedPng.includes(Buffer.from('zTXt'))).toBe(false);
      expect(collectedPng.includes(Buffer.from('TRAILING_'))).toBe(false);
      expect(collectedPng.includes(Buffer.from('IHDR'))).toBe(true);
      expect(collectedPng.includes(Buffer.from('IDAT'))).toBe(true);
      expect(collectedPng.includes(Buffer.from('IEND'))).toBe(true);
      expect(existsSync(join(vaultDir, 'evidence', '02-fake.png'))).toBe(false);
      expect(existsSync(join(vaultDir, 'evidence', '03-magic-only.png'))).toBe(
        false,
      );
      expect(existsSync(join(vaultDir, 'extra-unknown.txt'))).toBe(false);
      expect(existsSync(join(vaultDir, 'logs', 'leak.log'))).toBe(false);

      const summary = JSON.parse(
        readFileSync(join(vaultDir, 'logs', 'workload-summary.json'), 'utf8'),
      );
      expect(summary.schemaVersion).toBe('verify-pr-guest-workload-v1');
      expect(summary.baseQwenPinned).toBe(true);
      expect(summary.skillSha256).toBe(baseSkillSha12);
      expect(summary.cliVersion).toBe('qwen-code 0.29.0-test');
      expect(summary.usedFallback).toBe(false);
      expect(summary.agentExitCode).toBe(0);
      expect(summary.droppedFiles).toEqual(
        expect.arrayContaining([
          'boundary.json:authority-file',
          'execution-record.json:authority-file',
          'extra-unknown.txt:disallowed-filename',
          'evidence/02-fake.png:invalid-png-magic',
          'logs/leak.log:non-regular',
        ]),
      );
      expect(summary.sanitizedFiles).toEqual(
        expect.arrayContaining(['report.md', 'logs/harness.log']),
      );
      expect(
        readFileSync(join(vaultDir, 'logs', 'agent-stdout.log'), 'utf8'),
      ).toContain('stream-json line');
      expect(
        readFileSync(join(vaultDir, 'logs', 'agent-stderr.log'), 'utf8'),
      ).toContain('warn stderr diag');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'removes PR-introduced .qwen when baseRefOid has no .qwen tree',
    async () => {
      const root = makeTempDir('vgw-noqwen-');
      const repoDir = join(root, 'src-repo');
      const launcherDir = join(root, 'launcher');
      const vaultDir = join(root, 'vault');
      const guestWork = join(root, 'guest-work');
      mkdirSync(launcherDir, { mode: 0o700 });
      mkdirSync(vaultDir, { mode: 0o700 });

      const { baseRefOid, headRefOid } = makeFixtureRepo(repoDir, {
        includeBaseQwen: false,
      });
      const { path: contextPath, sha256: contextSha256 } = makeHostContext(
        root,
        baseRefOid,
        headRefOid,
      );
      const { sysNet, procMounts, urandom } = createFakeIsolationFixtures(root);
      const upstream = await startFakeOpenAiServer();

      const qwenPresentFile = join(root, 'qwen-present.txt');
      const fakeCli = join(root, 'fake-qwen');
      writeFileSync(
        fakeCli,
        `#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
if sys.argv[1:] == ["--version"]:
    print("0.29.0")
    sys.exit(0)
ws = Path(os.environ["QWEN_VERIFY_WORKSPACE"])
Path(${JSON.stringify(qwenPresentFile)}).write_text("yes" if (ws / ".qwen").exists() else "no")
out = Path(os.environ["QWEN_VERIFY_OUTPUT_DIR"])
out.mkdir(parents=True, exist_ok=True)
head_oid = os.environ["QWEN_VERIFY_HEAD_OID"]
(out / "verdict.txt").write_text("merge-ready\\n")
(out / "assertions.json").write_text(json.dumps({"pass": 1, "fail": 0, "total": 1, "transform": "none"}) + "\\n")
(out / "report.md").write_text("merge-ready · 1 passed · 0 failed · 1 total · " + head_oid + "\\n\\n## Methodology\\n\\n**Boundary.** microVM.\\n**Transform.** none.\\n")
`,
        { mode: 0o755 },
      );
      chmodSync(fakeCli, 0o755);

      const { kernel, rootfs } = makeGoldenStubs(root);
      const plan = makePlan(root, 'gw-noqwen-01');

      const res = await runHardwareRound({
        contextPath,
        contextSha256,
        launcherDir,
        vaultDir,
        approvedRoots: [root],
        backendVersion: 'firecracker-test',
        platform: 'linux-arm64',
        sourceKernelPath: kernel,
        sourceRootfsPath: rootfs,
        stageAssets: true,
        applyChown: false,
        plan,
        runChecker: true,
        verifyLivePid: false,
        roundInput: { repoDir, baseRefOid, headRefOid },
        modelProxy: {
          baseUrl: upstream.baseUrl,
          apiKey: 'real-key',
          model: 'qwen3-coder-plus',
          maxRequests: 4,
        },
        launchBackend: makeWorkloadLauncher({
          guestWorkDir: guestWork,
          sysNet,
          procMounts,
          urandom,
          fakeCliPath: fakeCli,
        }),
      });

      expect(res.ok, JSON.stringify(res, null, 2)).toBe(true);
      expect(readFileSync(qwenPresentFile, 'utf8')).toBe('no');
      const summary = JSON.parse(
        readFileSync(join(vaultDir, 'logs', 'workload-summary.json'), 'utf8'),
      );
      expect(summary.baseQwenPinned).toBe(false);
      expect(summary.skillSha256).toBeNull();
    },
  );

  it.skipIf(process.platform === 'win32')(
    'falls back fail-closed to a verify-pr-check-passing inconclusive report on crash+bad mutations, contradictory triad, missing model, and process-group timeout',
    async () => {
      const root = makeTempDir('vgw-fail-');
      const repoDir = join(root, 'src-repo');
      const { baseRefOid, headRefOid } = makeFixtureRepo(repoDir);
      const { path: contextPath, sha256: contextSha256 } = makeHostContext(
        root,
        baseRefOid,
        headRefOid,
      );
      const { sysNet, procMounts, urandom } = createFakeIsolationFixtures(root);
      const upstream = await startFakeOpenAiServer();

      async function runScenario(
        name,
        cliScript,
        { model = 'qwen3-coder-plus', extraEnv = {} } = {},
      ) {
        const sub = join(root, name);
        const launcherDir = join(sub, 'launcher');
        const vaultDir = join(sub, 'vault');
        const guestWork = join(sub, 'guest-work');
        mkdirSync(launcherDir, { recursive: true, mode: 0o700 });
        mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
        const cli = join(sub, 'fake-qwen');
        writeFileSync(cli, cliScript, { mode: 0o755 });
        chmodSync(cli, 0o755);

        const { kernel, rootfs } = makeGoldenStubs(sub);
        const plan = makePlan(sub, `gw-${name}`);

        const res = await runHardwareRound({
          contextPath,
          contextSha256,
          launcherDir,
          vaultDir,
          approvedRoots: [root],
          backendVersion: 'firecracker-test',
          platform: 'linux-arm64',
          sourceKernelPath: kernel,
          sourceRootfsPath: rootfs,
          stageAssets: true,
          applyChown: false,
          plan,
          runChecker: true,
          verifyLivePid: false,
          roundInput: { repoDir, baseRefOid, headRefOid },
          modelProxy: {
            baseUrl: upstream.baseUrl,
            apiKey: 'real-key',
            ...(model ? { model } : {}),
            maxRequests: 4,
          },
          launchBackend: makeWorkloadLauncher({
            guestWorkDir: guestWork,
            sysNet,
            procMounts,
            urandom,
            fakeCliPath: cli,
            extraEnv,
            expectZeroExit: false,
          }),
        });
        return { res, vaultDir };
      }

      // (a) Agent crashes after writing malformed mutations.json + incomplete triad
      const crash = await runScenario(
        'crash',
        `#!/usr/bin/env python3
import os, sys
from pathlib import Path
if sys.argv[1:] == ["--version"]:
    print("0.29.0")
    sys.exit(0)
out = Path(os.environ["QWEN_VERIFY_OUTPUT_DIR"])
out.mkdir(parents=True, exist_ok=True)
(out / "mutations.json").write_text("[]\\n")
(out / "report.md").write_text("partial\\n")
sys.stderr.write("fatal crash\\n")
sys.exit(2)
`,
      );
      expect(crash.res.ok, JSON.stringify(crash.res, null, 2)).toBe(true);
      expect(crash.res.checkExitCode).toBe(0);
      expect(
        readFileSync(join(crash.vaultDir, 'verdict.txt'), 'utf8').trim(),
      ).toBe('inconclusive');
      // Malformed mutations.json must be scrubbed on fallback so checker stays green
      expect(existsSync(join(crash.vaultDir, 'mutations.json'))).toBe(false);
      const crashSummary = JSON.parse(
        readFileSync(
          join(crash.vaultDir, 'logs', 'workload-summary.json'),
          'utf8',
        ),
      );
      expect(crashSummary.usedFallback).toBe(true);
      expect(crashSummary.agentExitCode).toBe(2);

      // (b) Agent exits 0 with contradictory merge-ready + fail=1 triad
      const badTriad = await runScenario(
        'badtriad',
        `#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
if sys.argv[1:] == ["--version"]:
    print("0.29.0")
    sys.exit(0)
out = Path(os.environ["QWEN_VERIFY_OUTPUT_DIR"])
out.mkdir(parents=True, exist_ok=True)
(out / "verdict.txt").write_text("merge-ready\\n")
(out / "assertions.json").write_text(json.dumps({"pass": 0, "fail": 1, "total": 1}) + "\\n")
(out / "report.md").write_text("bogus\\n")
`,
      );
      expect(badTriad.res.ok, JSON.stringify(badTriad.res, null, 2)).toBe(true);
      expect(badTriad.res.checkExitCode).toBe(0);
      expect(
        readFileSync(join(badTriad.vaultDir, 'verdict.txt'), 'utf8').trim(),
      ).toBe('inconclusive');
      const badSummary = JSON.parse(
        readFileSync(
          join(badTriad.vaultDir, 'logs', 'workload-summary.json'),
          'utf8',
        ),
      );
      expect(badSummary.fallbackReason).toMatch(/merge-ready contradicts fail/);

      // (c) Missing model identifier fails closed before launching agent
      const noModel = await runScenario('nomodel', '#!/bin/sh\nexit 0\n', {
        model: null,
      });
      expect(noModel.res.ok, JSON.stringify(noModel.res, null, 2)).toBe(true);
      expect(noModel.res.checkExitCode).toBe(0);
      expect(
        readFileSync(join(noModel.vaultDir, 'verdict.txt'), 'utf8').trim(),
      ).toBe('inconclusive');
      const noModelSummary = JSON.parse(
        readFileSync(
          join(noModel.vaultDir, 'logs', 'workload-summary.json'),
          'utf8',
        ),
      );
      expect(noModelSummary.fallbackReason).toMatch(/missing or invalid model/);

      // (d) Agent timeout kills the entire child process group cleanly
      const childPidFile = join(root, 'timeout-grandchild.pid');
      const timedOut = await runScenario(
        'timeout',
        `#!/usr/bin/env python3
import subprocess, sys, time
from pathlib import Path
if sys.argv[1:] == ["--version"]:
    print("0.29.0")
    sys.exit(0)
sub = subprocess.Popen(["sleep", "60"])
Path(${JSON.stringify(childPidFile)}).write_text(str(sub.pid))
time.sleep(60)
`,
        { extraEnv: { QWEN_VERIFY_AGENT_TIMEOUT: '2' } },
      );
      expect(timedOut.res.ok, JSON.stringify(timedOut.res, null, 2)).toBe(true);
      expect(timedOut.res.checkExitCode).toBe(0);
      expect(
        readFileSync(join(timedOut.vaultDir, 'verdict.txt'), 'utf8').trim(),
      ).toBe('inconclusive');
      const toSummary = JSON.parse(
        readFileSync(
          join(timedOut.vaultDir, 'logs', 'workload-summary.json'),
          'utf8',
        ),
      );
      expect(toSummary.agentTimedOut).toBe(true);
      const grandchildPid = Number(readFileSync(childPidFile, 'utf8').trim());
      let alive = true;
      try {
        process.kill(grandchildPid, 0);
        // Inside containers without a dedicated init reaper, a SIGKILL'd
        // grandchild can remain as a zombie ('Z') until PID 1 reaps it.
        if (existsSync(`/proc/${grandchildPid}/stat`)) {
          const statLine = readFileSync(`/proc/${grandchildPid}/stat`, 'utf8');
          const rparen = statLine.lastIndexOf(')');
          const state =
            rparen !== -1 ? statLine.slice(rparen + 2, rparen + 3) : '';
          if (state === 'Z' || state === 'X') alive = false;
        }
      } catch (err) {
        if (err.code === 'ESRCH') alive = false;
      }
      expect(alive).toBe(false);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'ensure_traverse_ancestors adds execute-only o+x (never o+r/o+w) to 0700 parent dirs like /work',
    () => {
      const root = makeTempDir('vgw-trav-');
      const parent = join(root, 'work-root');
      const child = join(parent, 'qc-guest-01');
      mkdirSync(parent, { mode: 0o700 });
      mkdirSync(child, { mode: 0o700 });
      chmodSync(parent, 0o700);
      chmodSync(child, 0o700);

      const pyOut = execFileSync(
        'python3',
        [
          '-c',
          `import importlib.util, json, os, stat
spec = importlib.util.spec_from_file_location("gw", ${JSON.stringify(GUEST_WORKLOAD_PY)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
mod.ensure_traverse_ancestors(${JSON.stringify(child)})
print(json.dumps({
  "parent": oct(stat.S_IMODE(os.stat(${JSON.stringify(parent)}).st_mode)),
  "child": oct(stat.S_IMODE(os.stat(${JSON.stringify(child)}).st_mode)),
}))`,
        ],
        { encoding: 'utf8' },
      );
      const modes = JSON.parse(pyOut);
      expect(modes.parent).toBe('0o701');
      expect(modes.child).toBe('0o701');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'adversarial artifact defenses: scrubs 0x7f DEL filenames from workload-summary.json, caps massive spam dirs, rejects invalid mutations.json schema, and reaps orphaned background children after exit 0',
    () => {
      const root = makeTempDir('vgw-adv-');
      const srcDir = join(root, 'src-round');
      const artDir = join(root, 'artifacts');
      mkdirSync(srcDir, { recursive: true });
      mkdirSync(artDir, { recursive: true });

      // Valid triad + malformed mutations.json (object missing coverageClaim & rows)
      writeFileSync(join(srcDir, 'verdict.txt'), 'merge-ready\n');
      writeFileSync(
        join(srcDir, 'assertions.json'),
        '{"pass":1,"fail":0,"total":1}\n',
      );
      writeFileSync(join(srcDir, 'report.md'), 'ok\n');
      writeFileSync(join(srcDir, 'mutations.json'), '{"bogus":true}\n');
      // Adversarial filename containing literal 0x7f (DEL) + 600 spam files
      writeFileSync(join(srcDir, 'evil\x7fname.txt'), 'spam');
      for (let i = 0; i < 600; i += 1) {
        writeFileSync(
          join(srcDir, `spam-${String(i).padStart(4, '0')}.txt`),
          'x',
        );
      }

      // Create a log file whose per-round token straddles the tail-truncation cut
      const bigLog = join(root, 'straddle.log');
      const tok = 'tok-secret-0123456789abcdef0123456789abcdef';
      writeFileSync(bigLog, `${'A'.repeat(1000)}${tok}${'B'.repeat(900)}\n`);

      const pyOut = execFileSync(
        'python3',
        [
          '-c',
          `import importlib.util, json
spec = importlib.util.spec_from_file_location("gw", ${JSON.stringify(GUEST_WORKLOAD_PY)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
stage = mod.collect_and_sanitize_artifacts(${JSON.stringify(srcDir)}, ${JSON.stringify(artDir)})
errs = mod.validate_collected_triad(${JSON.stringify(artDir)})
mod._write_summary_and_logs(${JSON.stringify(artDir)}, summary={"droppedFiles": stage["dropped"], "droppedCount": stage["droppedCount"]})
raw = open(${JSON.stringify(join(artDir, 'logs', 'workload-summary.json'))}, "rb").read()
tail_txt = mod._read_tail_sanitized(${JSON.stringify(bigLog)}, 1020, redact_tokens=(${JSON.stringify(tok)},))
print(json.dumps({
  "collected": sorted(stage["collected"]),
  "droppedLen": len(stage["dropped"]),
  "droppedCount": stage["droppedCount"],
  "hasDelByte": (0x7f in raw),
  "summaryBytes": len(raw),
  "triadErrors": errs,
  "tailHasFullTok": (${JSON.stringify(tok)} in tail_txt),
  "tailHasHalfTok": ("456789abcdef0123456789abcdef" in tail_txt),
  "tailHasPlaceholder": ("<redacted-round-token>" in tail_txt),
}))`,
        ],
        { encoding: 'utf8' },
      );
      const res = JSON.parse(pyOut);
      expect(res.collected).toEqual([
        'assertions.json',
        'mutations.json',
        'report.md',
        'verdict.txt',
      ]);
      expect(res.droppedLen).toBeLessThanOrEqual(128);
      expect(res.droppedCount).toBeGreaterThan(128);
      expect(res.hasDelByte).toBe(false);
      expect(res.summaryBytes).toBeLessThan(64 * 1024);
      expect(res.triadErrors.join(';')).toMatch(/coverageClaim/);
      expect(res.triadErrors.join(';')).toMatch(/rows/);
      expect(res.tailHasFullTok).toBe(false);
      expect(res.tailHasHalfTok).toBe(false);
      expect(res.tailHasPlaceholder).toBe(true);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'resolve_drop_user falls back from node to nobody, fails closed when neither non-root account exists or explicit QWEN_VERIFY_AGENT_USER is empty/missing/uid-0, and run_workload converts resolution errors to inconclusive',
    () => {
      const root = makeTempDir('vgw-drop-');
      const repoDir = join(root, 'repo');
      const { baseRefOid, headRefOid } = makeFixtureRepo(repoDir);
      const inputsDir = join(root, 'inputs');
      const artifactsDir = join(root, 'artifacts');
      mkdirSync(inputsDir, { mode: 0o700 });
      mkdirSync(artifactsDir, { mode: 0o700 });
      const fakeQwen = join(root, 'fake-qwen');
      writeFileSync(fakeQwen, '#!/bin/sh\necho "0.28.7"\n', { mode: 0o755 });
      writeFileSync(
        join(inputsDir, 'manifest.json'),
        JSON.stringify({
          schemaVersion: 'verify-pr-vm-input-v1',
          runId: 'drop-fail-closed-1',
          repo: 'QwenLM/qwen-code',
          prNumber: 18697,
          baseRefOid,
          headRefOid,
          bundleSha256: '0'.repeat(64),
          bundleBytes: 64,
          entropyHex: 'a'.repeat(64),
          modelProxy: {
            port: 54,
            nonce: 'n',
            token: 't',
            basePath: '/v1',
            model: 'test-model',
          },
          prContext: {
            repo: 'QwenLM/qwen-code',
            pr: 18697,
            baseRefOid,
            headRefOid,
            title: 'Drop user fail-closed test',
          },
        }),
      );

      const inheritedHome = join(root, 'inherited-home');
      const workloadHome = join(root, 'wl-home');
      mkdirSync(inheritedHome, { mode: 0o700 });
      mkdirSync(workloadHome, { mode: 0o700 });

      const pyOut = execFileSync(
        'python3',
        [
          '-c',
          `import importlib.util, json, os, pathlib, types
spec = importlib.util.spec_from_file_location("gw", ${JSON.stringify(GUEST_WORKLOAD_PY)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
mod.os.geteuid = lambda: 0

fake_pw = {
    "nobody": types.SimpleNamespace(pw_name="nobody", pw_uid=65534, pw_gid=65534),
}
def fake_getpwnam(name):
    if name in fake_pw:
        return fake_pw[name]
    raise KeyError(name)
mod.pwd.getpwnam = fake_getpwnam

def capture_err(fn):
    try:
        fn()
        return None
    except RuntimeError as exc:
        return str(exc)

os.environ.pop("QWEN_VERIFY_AGENT_USER", None)
os.environ.pop("QWEN_VERIFY_KEEP_ROOT", None)
r_fallback = mod.resolve_drop_user()

# node with uid 0 must be skipped in favor of non-root nobody
fake_pw["node"] = types.SimpleNamespace(pw_name="node", pw_uid=0, pw_gid=0)
r_skip_uid0_node = mod.resolve_drop_user()

# Both node and nobody having uid 0 must fail closed (never silently run as UID 0)
fake_pw["nobody"] = types.SimpleNamespace(pw_name="nobody", pw_uid=0, pw_gid=0)
both_uid0_err = capture_err(mod.resolve_drop_user)

# Neither node nor nobody present in /etc/passwd must fail closed
fake_pw.clear()
neither_present_err = capture_err(mod.resolve_drop_user)

# Normal non-root node takes precedence over nobody when unset
fake_pw["nobody"] = types.SimpleNamespace(pw_name="nobody", pw_uid=65534, pw_gid=65534)
fake_pw["node"] = types.SimpleNamespace(pw_name="node", pw_uid=1000, pw_gid=1000)
r_prefers_node = mod.resolve_drop_user()

# D4: Explicit non-root QWEN_VERIFY_AGENT_USER override succeeds and selects that user over node
os.environ["QWEN_VERIFY_AGENT_USER"] = "nobody"
r_explicit_nobody = mod.resolve_drop_user()

# Explicit empty / whitespace QWEN_VERIFY_AGENT_USER fails closed
os.environ["QWEN_VERIFY_AGENT_USER"] = ""
explicit_empty_err = capture_err(mod.resolve_drop_user)
os.environ["QWEN_VERIFY_AGENT_USER"] = "   "
explicit_space_err = capture_err(mod.resolve_drop_user)

# Explicit missing user fails closed instead of silently running as UID 0
os.environ["QWEN_VERIFY_AGENT_USER"] = "missing-custom-user"
explicit_missing_err = capture_err(mod.resolve_drop_user)

# Explicit uid-0 user fails closed instead of silently running as UID 0
fake_pw["root"] = types.SimpleNamespace(pw_name="root", pw_uid=0, pw_gid=0)
os.environ["QWEN_VERIFY_AGENT_USER"] = "root"
explicit_uid0_err = capture_err(mod.resolve_drop_user)

os.environ.pop("QWEN_VERIFY_AGENT_USER", None)
os.environ["QWEN_VERIFY_KEEP_ROOT"] = "1"
r_keep_root = mod.resolve_drop_user()

# End-to-end run_workload wiring (R3-1: isolate HOME inside temp workloadHome)
os.environ.pop("QWEN_VERIFY_KEEP_ROOT", None)
os.environ["HOME"] = ${JSON.stringify(workloadHome)}
os.environ["QWEN_VERIFY_AGENT_USER"] = ""
os.environ["QWEN_VERIFY_WORKSPACE"] = ${JSON.stringify(repoDir)}
os.environ["QWEN_VERIFY_INPUTS_DIR"] = ${JSON.stringify(inputsDir)}
os.environ["QWEN_VERIFY_ARTIFACTS_DIR"] = ${JSON.stringify(artifactsDir)}
os.environ["QWEN_VERIFY_BASE_OID"] = ${JSON.stringify(baseRefOid)}
os.environ["QWEN_VERIFY_HEAD_OID"] = ${JSON.stringify(headRefOid)}
os.environ["OPENAI_BASE_URL"] = "http://127.0.0.1:9/v1"
os.environ["OPENAI_API_KEY"] = "round-token"
os.environ["QWEN_VERIFY_CLI_BIN"] = ${JSON.stringify(fakeQwen)}
wl_rc = mod.run_workload()
wl_verdict = (pathlib.Path(${JSON.stringify(artifactsDir)}) / "verdict.txt").read_text().strip()
wl_summary = json.loads((pathlib.Path(${JSON.stringify(artifactsDir)}) / "logs" / "workload-summary.json").read_text())

print(json.dumps({
    "fallback": list(r_fallback) if r_fallback else None,
    "skipUid0Node": list(r_skip_uid0_node) if r_skip_uid0_node else None,
    "bothUid0Err": both_uid0_err,
    "neitherPresentErr": neither_present_err,
    "prefersNode": list(r_prefers_node) if r_prefers_node else None,
    "explicitNobody": list(r_explicit_nobody) if r_explicit_nobody else None,
    "explicitEmptyErr": explicit_empty_err,
    "explicitSpaceErr": explicit_space_err,
    "explicitMissingErr": explicit_missing_err,
    "explicitUid0Err": explicit_uid0_err,
    "keepRoot": list(r_keep_root) if r_keep_root else None,
    "wlRc": wl_rc,
    "wlVerdict": wl_verdict,
    "wlFallbackReason": wl_summary.get("fallbackReason"),
}))`,
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, HOME: inheritedHome },
        },
      );
      const parsed = JSON.parse(pyOut);
      expect(parsed.fallback).toEqual(['nobody', 65534, 65534]);
      expect(parsed.skipUid0Node).toEqual(['nobody', 65534, 65534]);
      expect(parsed.bothUid0Err).toMatch(/no non-root guest agent user/);
      expect(parsed.neitherPresentErr).toMatch(/no non-root guest agent user/);
      expect(parsed.prefersNode).toEqual(['node', 1000, 1000]);
      expect(parsed.explicitNobody).toEqual(['nobody', 65534, 65534]);
      expect(parsed.explicitEmptyErr).toMatch(/is empty/);
      expect(parsed.explicitSpaceErr).toMatch(/is empty/);
      expect(parsed.explicitMissingErr).toMatch(/does not exist.*refusing/);
      expect(parsed.explicitUid0Err).toMatch(/resolves to uid 0.*refusing/);
      expect(parsed.keepRoot).toBeNull();
      expect(parsed.wlRc).toBe(0);
      expect(parsed.wlVerdict).toBe('inconclusive');
      expect(parsed.wlFallbackReason).toMatch(
        /failed to resolve non-root agent user:.*is empty/,
      );
      // R3-1 pin: all workload directories stay inside workloadHome, zero leakage into inheritedHome
      expect(existsSync(join(workloadHome, 'verify-context', 'pr.json'))).toBe(
        true,
      );
      for (const leaked of [
        'agent-home',
        'agent-logs',
        'scratch',
        'verify-context',
      ]) {
        expect(existsSync(join(inheritedHome, leaked)), leaked).toBe(false);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'wires /opt-only Java/Maven PATH (R2-8), system-PATH-only Maven MAVEN_OPTS without gateway (R2-6, R2-17), and writable per-round Playwright cache over read-only pre-baked dir (R2-7, R2-17)',
    () => {
      const root = makeTempDir('gwl-toolchain-');
      const agentHome1 = join(root, 'home-opt');
      const agentHome2 = join(root, 'home-sysmvn');
      const optJavaBin = join(root, 'opt-java', 'bin');
      const optMvnBin = join(root, 'opt-maven', 'bin');
      const sysBin = join(root, 'sys-bin');
      const prebakedPw = join(root, 'opt-ms-playwright');
      const revADir = join(prebakedPw, 'chromium-1228');
      const prebakedLinks = join(prebakedPw, '.links');
      const prebakedDirlock = join(prebakedPw, '__dirlock');
      mkdirSync(agentHome1, { recursive: true });
      mkdirSync(agentHome2, { recursive: true });
      mkdirSync(optJavaBin, { recursive: true });
      mkdirSync(optMvnBin, { recursive: true });
      mkdirSync(sysBin, { recursive: true });
      mkdirSync(revADir, { recursive: true });
      mkdirSync(prebakedLinks, { recursive: true });
      mkdirSync(prebakedDirlock, { recursive: true });

      writeFileSync(join(optJavaBin, 'java'), '#!/bin/sh\necho OPT_JAVA_OK\n', {
        mode: 0o755,
      });
      writeFileSync(join(optMvnBin, 'mvn'), '#!/bin/sh\necho OPT_MVN_OK\n', {
        mode: 0o755,
      });
      writeFileSync(join(sysBin, 'mvn'), '#!/bin/sh\necho SYS_MVN_OK\n', {
        mode: 0o755,
      });
      writeFileSync(join(revADir, 'INSTALLATION_COMPLETE'), 'revA\n', {
        mode: 0o444,
      });
      writeFileSync(join(prebakedLinks, 'prebaked-sha1'), '/opt/pw\n', {
        mode: 0o444,
      });
      // Lock pre-baked dir, .links, and __dirlock read-only (0555) to verify R2-7 & M24 never write into /opt
      chmodSync(revADir, 0o555);
      chmodSync(prebakedLinks, 0o555);
      chmodSync(prebakedDirlock, 0o555);
      chmodSync(prebakedPw, 0o555);

      try {
        const pyOut = execFileSync(
          'python3',
          [
            '-c',
            `import importlib.util, json, os, subprocess
from pathlib import Path
spec = importlib.util.spec_from_file_location("gw", ${JSON.stringify(GUEST_WORKLOAD_PY)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# Case 1 (R2-8 + R2-7 + M24 + R2-17): /opt-only Java & Maven, no gateway, read-only pre-baked Playwright cache with .links and __dirlock
pw_cache = mod.prepare_playwright_cache(${JSON.stringify(agentHome1)}, prebaked_dir=${JSON.stringify(prebakedPw)})
env1 = {"PATH": "/opt/python/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"}
mod.configure_runtime_toolchain_env(
    env1,
    ${JSON.stringify(agentHome1)},
    maven_mirror_configured=False,
    playwright_cache_dir=pw_cache,
    java_home_dir=${JSON.stringify(join(root, 'opt-java'))},
    maven_home_dir=${JSON.stringify(join(root, 'opt-maven'))},
)
java_out = subprocess.check_output(["java"], env=env1, text=True).strip()
mvn_out = subprocess.check_output(["mvn"], env=env1, text=True).strip()
# Simulate Playwright registry.install(): create __dirlock, mkdir .links, write .links/<sha1>, and install rev B
pw_path = Path(env1["PLAYWRIGHT_BROWSERS_PATH"])
links_is_symlink = (pw_path / ".links").is_symlink()
dirlock_is_symlink = (pw_path / "__dirlock").is_symlink()
(pw_path / "__dirlock").mkdir()
round_links = pw_path / ".links"
round_links.mkdir(exist_ok=True)
(round_links / "workspace-pkg-sha1").write_text("/work/repo/node_modules/playwright-core\\n")
rev_b = pw_path / "chromium-1200"
rev_b.mkdir()
(rev_b / "INSTALLATION_COMPLETE").write_text("revB\\n")
rev_a_readable = (pw_path / "chromium-1228" / "INSTALLATION_COMPLETE").read_text().strip()

# Case 2 (R2-6): system-PATH-only mvn (no /opt/maven, no gateway) still sets MAVEN_OPTS
env2 = {"PATH": ${JSON.stringify(sysBin)} + ":/usr/bin:/bin"}
mod.configure_runtime_toolchain_env(
    env2,
    ${JSON.stringify(agentHome2)},
    maven_mirror_configured=False,
    playwright_cache_dir=None,
    java_home_dir=${JSON.stringify(join(root, 'no-such-java'))},
    maven_home_dir=${JSON.stringify(join(root, 'no-such-maven'))},
)

print(json.dumps({
    "env1Path": env1["PATH"],
    "env1JavaHome": env1.get("JAVA_HOME"),
    "env1MavenHome": env1.get("MAVEN_HOME"),
    "env1MavenOpts": env1.get("MAVEN_OPTS"),
    "env1PwPath": env1.get("PLAYWRIGHT_BROWSERS_PATH"),
    "javaOut": java_out,
    "mvnOut": mvn_out,
    "linksIsSymlink": links_is_symlink,
    "dirlockIsSymlink": dirlock_is_symlink,
    "roundLinksWritable": (round_links / "workspace-pkg-sha1").is_file(),
    "prebakedLinksEntries": sorted(os.listdir(${JSON.stringify(prebakedLinks)})),
    "revAReadable": rev_a_readable,
    "revBInstalledInRoundCache": (rev_b / "INSTALLATION_COMPLETE").is_file(),
    "prebakedEntries": sorted(os.listdir(${JSON.stringify(prebakedPw)})),
    "env2MavenHome": env2.get("MAVEN_HOME"),
    "env2MavenOpts": env2.get("MAVEN_OPTS"),
}))`,
          ],
          { encoding: 'utf8' },
        );
        const res = JSON.parse(pyOut);
        expect(res.env1JavaHome).toBe(join(root, 'opt-java'));
        expect(res.env1MavenHome).toBe(join(root, 'opt-maven'));
        expect(res.env1MavenOpts).toBe(`-Duser.home=${agentHome1}`);
        expect(res.env1Path).toContain(
          '/opt/python/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
        );
        expect(res.javaOut).toBe('OPT_JAVA_OK');
        expect(res.mvnOut).toBe('OPT_MVN_OK');
        expect(res.env1PwPath).toBe(
          join(agentHome1, '.cache', 'ms-playwright'),
        );
        expect(res.linksIsSymlink).toBe(false);
        expect(res.dirlockIsSymlink).toBe(false);
        expect(res.roundLinksWritable).toBe(true);
        expect(res.prebakedLinksEntries).toEqual(['prebaked-sha1']);
        expect(res.revAReadable).toBe('revA');
        expect(res.revBInstalledInRoundCache).toBe(true);
        expect(res.prebakedEntries).toEqual([
          '.links',
          '__dirlock',
          'chromium-1228',
        ]);
        expect(res.env2MavenHome).toBeNull();
        expect(res.env2MavenOpts).toBe(`-Duser.home=${agentHome2}`);

        // R1-3: read_workspace_shallow_boundaries & build_agent_prompts disclose shallow truncation only when .git/shallow exists
        const shallowWs = join(root, 'ws-shallow');
        const fullWs = join(root, 'ws-full');
        mkdirSync(join(shallowWs, '.git'), { recursive: true });
        mkdirSync(join(fullWs, '.git'), { recursive: true });
        const boundOid = 'a'.repeat(40);
        writeFileSync(join(shallowWs, '.git', 'shallow'), `${boundOid}\n`);
        const promptCheck = JSON.parse(
          execFileSync(
            'python3',
            [
              '-c',
              `import importlib.util, json
spec = importlib.util.spec_from_file_location("gw", ${JSON.stringify(GUEST_WORKLOAD_PY)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
b_shallow = mod.read_workspace_shallow_boundaries(${JSON.stringify(shallowWs)})
b_full = mod.read_workspace_shallow_boundaries(${JSON.stringify(fullWs)})
manifest = {"prNumber": 1, "repo": "QwenLM/qwen-code", "baseRefOid": "b"*40, "headRefOid": "c"*40}
_, sys_shallow = mod.build_agent_prompts(manifest=manifest, workspace_dir=${JSON.stringify(shallowWs)}, scratch_dir="/tmp", output_dir="/tmp/o", prev_report_path=None, shallow_boundaries=b_shallow)
_, sys_full = mod.build_agent_prompts(manifest=manifest, workspace_dir=${JSON.stringify(fullWs)}, scratch_dir="/tmp", output_dir="/tmp/o", prev_report_path=None, shallow_boundaries=b_full)
print(json.dumps({"bShallow": b_shallow, "bFull": b_full, "sysShallow": sys_shallow, "sysFull": sys_full}))`,
            ],
            { encoding: 'utf8' },
          ),
        );
        expect(promptCheck.bShallow).toEqual([boundOid]);
        expect(promptCheck.bFull).toEqual([]);
        expect(promptCheck.sysShallow).toContain(
          'shallow (truncated at aaaaaaaaaaaa)',
        );
        expect(promptCheck.sysFull).not.toContain('shallow (truncated at');
      } finally {
        chmodSync(prebakedPw, 0o755);
        chmodSync(prebakedLinks, 0o755);
        chmodSync(prebakedDirlock, 0o755);
        chmodSync(revADir, 0o755);
      }
    },
  );
});
