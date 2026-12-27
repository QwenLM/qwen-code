/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { stepIn } from './verify-publish-harness.js';

describe('qwen-triage verify multi-upstream OpenAI pool', () => {
  it('routes verify proxy through multi-upstream pool and fails over on 429 across distinct base paths', () => {
    const runStep = stepIn('verify', 'Run verification agent');
    expect(runStep).toContain('UPSTREAM_POOL_FILE="$pool_file"');
    expect(runStep).toContain('UPSTREAM_POOL_OFFSET="half"');
    expect(runStep).toContain('OPENAI_PROXY_CHAT_ONLY=1');
    expect(runStep).toContain('cp -- "$pinned_proxy" "$proxy_script"');
    const proxyCode = readFileSync(
      '.github/scripts/ci/review-openai-proxy.cjs',
      'utf8',
    );
    const dir = mkdtempSync(join(tmpdir(), 'verify-proxy-pool-test-'));
    try {
      writeFileSync(join(dir, 'proxy.js'), proxyCode);
      writeFileSync(
        join(dir, 'upstreams.js'),
        [
          "const http = require('node:http');",
          "const fs = require('node:fs');",
          'const mode = process.argv[2];',
          'const portFile = process.argv[3];',
          'const logFile = process.argv[4];',
          'const s = http.createServer((req, res) => {',
          '  let b = "";',
          '  req.on("data", (c) => (b += c));',
          '  req.on("end", () => {',
          '    fs.appendFileSync(logFile, JSON.stringify({ mode, url: req.url, auth: req.headers.authorization, b }) + "\\n");',
          '    if (mode === "throttled") { res.writeHead(429); res.end("rate limit"); return; }',
          '    res.writeHead(200, { "content-type": "application/json" });',
          '    res.end(JSON.stringify({ ok: mode }));',
          '  });',
          '});',
          's.listen(0, "127.0.0.1", () => fs.writeFileSync(portFile, String(s.address().port)));',
        ].join('\n'),
      );
      const driver = [
        'set -u',
        // Egress proxy env makes the shared proxy exit before its port file;
        // the workflow clears these same variables before starting it.
        'unset HTTPS_PROXY https_proxy HTTP_PROXY http_proxy ALL_PROXY all_proxy',
        'node "$1/upstreams.js" healthy "$1/p0.port" "$1/hits.log" & U0=$!',
        'node "$1/upstreams.js" throttled "$1/p1.port" "$1/hits.log" & U1=$!',
        'for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$1/p0.port" ] && [ -s "$1/p1.port" ] && break; sleep 0.2; done',
        'P0="$(cat "$1/p0.port")"; P1="$(cat "$1/p1.port")"',
        'printf \'[{"id":"pai-1","baseUrl":"http://127.0.0.1:%s/api/predict/pai_ai_gw/v1","apiKey":"k-pai","weight":50,"selfHostedOnly":true},{"id":"bl-1","baseUrl":"http://127.0.0.1:%s/compatible-mode/v1","apiKey":"k-bl","weight":50,"selfHostedOnly":true}]\' "$P0" "$P1" > "$1/pool.json"',
        'REVIEW_OPENAI_BASE_URL="http://127.0.0.1:$P1/compatible-mode/v1" REVIEW_OPENAI_API_KEY=fallback \\',
        '  UPSTREAM_POOL_FILE="$1/pool.json" UPSTREAM_POOL_SEED=100 UPSTREAM_POOL_OFFSET=half \\',
        '  UPSTREAM_POOL_RUNNER_ENV=self-hosted OPENAI_PROXY_INFO_FILE="$1/info" \\',
        '  OPENAI_PROXY_CHAT_ONLY=1 QWEN_PROXY_NONCE=n1 PROXY_TOKEN=t1 node "$1/proxy.js" "$1/px.port" & PX=$!',
        'for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$1/px.port" ] && break; sleep 0.2; done',
        'P="$(cat "$1/px.port")"',
        'echo "info=$(cat "$1/info")"',
        'echo "resp1=$(curl -sS -X POST -H "authorization: Bearer t1" -H "content-type: application/json" -d \'{"turn":1}\' "http://127.0.0.1:$P/compatible-mode/v1/chat/completions")"',
        'echo "resp2=$(curl -sS -X POST -H "authorization: Bearer t1" -H "content-type: application/json" -d \'{"turn":2}\' "http://127.0.0.1:$P/compatible-mode/v1/chat/completions")"',
        'kill $U0 $U1 $PX 2>/dev/null',
      ].join('\n');
      const out = spawnSync('bash', ['-c', driver, '_', dir], {
        encoding: 'utf8',
        timeout: 60000,
      }).stdout;
      expect(out).toContain('info=pool:bl-1(2/2)@127.0.0.1');
      expect(out).toContain('resp1={"ok":"healthy"}');
      expect(out).toContain('resp2={"ok":"healthy"}');
      const hits = readFileSync(join(dir, 'hits.log'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(hits).toEqual([
        {
          mode: 'throttled',
          url: '/compatible-mode/v1/chat/completions',
          auth: 'Bearer k-bl',
          b: '{"turn":1}',
        },
        {
          mode: 'healthy',
          url: '/api/predict/pai_ai_gw/v1/chat/completions',
          auth: 'Bearer k-pai',
          b: '{"turn":1}',
        },
        {
          mode: 'healthy',
          url: '/api/predict/pai_ai_gw/v1/chat/completions',
          auth: 'Bearer k-pai',
          b: '{"turn":2}',
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pins review-openai-proxy.cjs from github.workflow_sha before PR build scripts run, even on stacked or stale merge-ref bases', () => {
    const workflow = parse(
      readFileSync('.github/workflows/qwen-triage.yml', 'utf8'),
    );
    const verifySteps = workflow.jobs.verify.steps;
    const checkoutIdx = verifySteps.findIndex(
      (s) => s.name === 'Checkout PR merge ref',
    );
    const pinInputsIdx = verifySteps.findIndex(
      (s) => s.name === 'Pin agent inputs from base',
    );
    const pinProxyIdx = verifySteps.findIndex(
      (s) => s.name === 'Pin workflow model proxy',
    );
    const buildIdx = verifySteps.findIndex(
      (s) => s.name === 'Install and build PR app',
    );
    expect(checkoutIdx).toBeGreaterThan(-1);
    expect(pinInputsIdx).toBeGreaterThan(checkoutIdx);
    expect(pinProxyIdx).toBeGreaterThan(pinInputsIdx);
    expect(buildIdx).toBeGreaterThan(pinProxyIdx);

    const pinProxyStep = verifySteps[pinProxyIdx];
    expect(pinProxyStep.env).toEqual({
      WORKFLOW_SHA: '${{ github.workflow_sha }}',
    });
    expect(pinProxyStep.run).toContain(
      "pin_dir='/usr/local/share/qwen-verify'",
    );
    const runVerifyStep = stepIn('verify', 'Run verification agent');
    expect(runVerifyStep).not.toContain('VERIFY_PINNED_PROXY_PATH');
    expect(runVerifyStep).not.toContain('PROXY_PIN_PATH');
    expect(runVerifyStep).toContain(
      "pinned_dir='/usr/local/share/qwen-verify'",
    );
    expect(runVerifyStep).toContain('[ ! -O "$pinned_proxy" ]');

    const dir = mkdtempSync(join(tmpdir(), 'verify-pin-workflow-proxy-'));
    const sh = (cmd, cwd) => {
      const res = spawnSync('bash', ['-euo', 'pipefail', '-c', cmd], {
        cwd,
        encoding: 'utf8',
      });
      expect(res.status, `${cmd}\n${res.stderr}`).toBe(0);
      return res.stdout.trim();
    };
    try {
      const originDir = join(dir, 'origin.git');
      const seedDir = join(dir, 'seed');
      const workDir = join(dir, 'workspace');
      mkdirSync(originDir, { recursive: true });
      mkdirSync(seedDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });

      sh('git init -q --bare .', originDir);
      // Enable direct SHA fetches (`uploadpack.allowReachableSHA1InWant`) like GitHub.
      sh('git config uploadpack.allowReachableSHA1InWant true', originDir);

      // Simulate stacked base branch (older commit before pool/nonce proxy) + PR head + merge ref,
      // while main (`workflowSha`) on origin has advanced with the current proxy script.
      sh(
        [
          'git init -q .',
          'git config user.email t@t && git config user.name t',
          'mkdir -p .github/scripts/ci',
          "printf '%s\\n' '// legacy proxy without nonce' > .github/scripts/ci/review-openai-proxy.cjs",
          'git add -A && git commit -qm "stacked-base"',
          'git branch -M stacked-base',
          `git remote add origin "${originDir}"`,
          'git push -q origin stacked-base',
          'git checkout -q -b pr-head',
          "printf '%s\\n' '// tampered PR proxy' > .github/scripts/ci/review-openai-proxy.cjs",
          'git commit -qam "pr-head"',
          'git checkout -q stacked-base',
          'git merge -q --no-ff pr-head -m "merge-ref"',
          'git update-ref refs/pull/21984/merge HEAD',
          'git push -q origin refs/pull/21984/merge:refs/pull/21984/merge',
          'git checkout -q -b main stacked-base',
          "printf '%s\\n' '// trusted workflow_sha proxy with nonce+pool' > .github/scripts/ci/review-openai-proxy.cjs",
          'git commit -qam "main-workflow-head"',
          'git push -q origin main',
        ].join(' && '),
        seedDir,
      );
      const workflowSha = sh('git rev-parse main', seedDir);

      // Shallow depth-2 checkout of refs/pull/21984/merge: workflowSha is NOT in local .git yet.
      sh(
        [
          'git init -q .',
          `git remote add origin "${originDir}"`,
          'git fetch -q --depth=2 origin refs/pull/21984/merge',
          'git checkout -q FETCH_HEAD',
        ].join(' && '),
        workDir,
      );
      const hasBefore = spawnSync(
        'git',
        ['cat-file', '-e', `${workflowSha}^{commit}`],
        { cwd: workDir },
      );
      expect(hasBefore.status).not.toBe(0);

      const binDir = join(dir, 'bin');
      mkdirSync(binDir, { recursive: true });
      // Stock macOS lacks GNU `timeout`, while the scripts Vitest suite runs on
      // both Linux and macOS CI lanes. Provide a pass-through shim when absent.
      writeFileSync(
        join(binDir, 'timeout'),
        [
          '#!/usr/bin/env bash',
          'while [ $# -gt 0 ]; do',
          '  case "$1" in',
          '    -k) shift 2 ;;',
          '    -*) shift ;;',
          '    [0-9]*) shift; break ;;',
          '    *) break ;;',
          '  esac',
          'done',
          'exec "$@"',
        ].join('\n'),
        { mode: 0o755 },
      );

      const pinDir = join(dir, 'pinned-root-dir');
      const pinPath = join(pinDir, 'review-openai-proxy.cjs');
      const runPin = (envOverrides, targetDir = pinDir) =>
        spawnSync(
          'bash',
          [
            '-c',
            pinProxyStep.run.replace(
              "pin_dir='/usr/local/share/qwen-verify'",
              `pin_dir=${JSON.stringify(targetDir)}`,
            ),
          ],
          {
            cwd: workDir,
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${process.env.PATH}:${binDir}`,
              WORKFLOW_SHA: workflowSha,
              ...envOverrides,
            },
          },
        );

      // Valid workflowSha: fetches from origin and pins exact workflow_sha blob with 0700/0600 perms.
      const ok = runPin({});
      expect(ok.status, ok.stderr).toBe(0);
      expect(readFileSync(pinPath, 'utf8').trim()).toBe(
        '// trusted workflow_sha proxy with nonce+pool',
      );
      if (process.platform !== 'win32') {
        expect(statSync(pinDir).mode & 0o777).toBe(0o700);
        expect(statSync(pinPath).mode & 0o077).toBe(0);
      }

      // Invalid SHA fails closed.
      const badSha = runPin({ WORKFLOW_SHA: 'not-a-sha' });
      expect(badSha.status).not.toBe(0);

      // Symlinked pin directory fails closed.
      const targetDir = join(dir, 'symlink-target');
      const symDir = join(dir, 'sym-pin-dir');
      mkdirSync(targetDir, { recursive: true });
      symlinkSync(targetDir, symDir);
      const badDir = runPin({}, symDir);
      expect(badDir.status).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it('logs secret-free skip reasons for invalid pool entries without leaking URLs or keys', () => {
    const proxyCode = readFileSync(
      '.github/scripts/ci/review-openai-proxy.cjs',
      'utf8',
    );
    const dir = mkdtempSync(join(tmpdir(), 'verify-proxy-skip-log-'));
    try {
      writeFileSync(join(dir, 'proxy.js'), proxyCode);
      const sentinelKey = 'sk-super-secret-never-log-me';
      const sentinelUrl = 'not-a-valid-url-secret-host.internal/v1';
      writeFileSync(
        join(dir, 'pool.json'),
        JSON.stringify([
          {
            id: 'good-slot-1',
            baseUrl: 'http://127.0.0.1:9/v1',
            apiKey: sentinelKey,
            weight: 10,
          },
          {
            id: 'good-slot-2',
            baseUrl: 'http://127.0.0.1:10/v1',
            apiKey: sentinelKey,
            weight: 10,
          },
          {
            id: 'bad-url-slot',
            baseUrl: sentinelUrl,
            apiKey: sentinelKey,
            weight: 10,
          },
          {
            id: 'no-key-slot',
            baseUrl: 'https://example.invalid/v1',
            apiKey: '',
            weight: 10,
          },
          {
            id: 'zero-weight-slot',
            baseUrl: 'https://example.invalid/v1',
            apiKey: sentinelKey,
            weight: 0,
          },
        ]),
      );
      const driver = [
        'set -u',
        'unset HTTPS_PROXY https_proxy HTTP_PROXY http_proxy ALL_PROXY all_proxy',
        'UPSTREAM_POOL_FILE="$1/pool.json" UPSTREAM_POOL_RUNNER_ENV=self-hosted \\',
        '  UPSTREAM_POOL_SEED=0 OPENAI_PROXY_INFO_FILE="$1/info" PROXY_TOKEN=t1 \\',
        '  node "$1/proxy.js" "$1/px.port" 2>"$1/px.err" & PX=$!',
        'for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$1/px.port" ] && break; sleep 0.2; done',
        'kill $PX 2>/dev/null || true',
        'wait $PX 2>/dev/null || true',
      ].join('\n');
      spawnSync('bash', ['-c', driver, '_', dir], {
        encoding: 'utf8',
        timeout: 30000,
      });
      const errLog = readFileSync(join(dir, 'px.err'), 'utf8');
      expect(errLog).toContain(
        'skipping pool entry #3 id=bad-url-slot reason=invalid_baseUrl',
      );
      expect(errLog).toContain(
        'skipping pool entry #4 id=no-key-slot reason=missing_apiKey',
      );
      expect(errLog).toContain(
        'skipping pool entry #5 id=zero-weight-slot reason=non_positive_weight',
      );
      expect(errLog).not.toContain(sentinelKey);
      expect(errLog).not.toContain(sentinelUrl);
      expect(readFileSync(join(dir, 'info'), 'utf8')).toContain(
        'pool:good-slot-1(1/2)@127.0.0.1',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('wires OPENAI_PROXY_MODEL_FILE in verify and scopes 429 failover to same-model slots only', () => {
    const runStep = stepIn('verify', 'Run verification agent');
    expect(runStep).toContain('OPENAI_PROXY_MODEL_FILE="$model_file"');
    expect(runStep).toContain(
      'OPENAI_MODEL="$(tr -d \'\\r\\n\' < "$model_file")"',
    );

    const proxyCode = readFileSync(
      '.github/scripts/ci/review-openai-proxy.cjs',
      'utf8',
    );
    const dir = mkdtempSync(join(tmpdir(), 'verify-proxy-model-test-'));
    try {
      writeFileSync(join(dir, 'proxy.js'), proxyCode);
      writeFileSync(
        join(dir, 'upstream.js'),
        [
          "const http = require('node:http');",
          "const fs = require('node:fs');",
          'const label = process.argv[2];',
          'const status = Number(process.argv[3]);',
          'const portFile = process.argv[4];',
          'const logFile = process.argv[5];',
          'const s = http.createServer((req, res) => {',
          '  let b = "";',
          '  req.on("data", (c) => (b += c));',
          '  req.on("end", () => {',
          '    const parsed = JSON.parse(b);',
          '    fs.appendFileSync(logFile, JSON.stringify({ label, model: parsed.model }) + "\\n");',
          '    res.writeHead(status, { "content-type": "application/json" });',
          '    res.end(JSON.stringify({ ok: label }));',
          '  });',
          '});',
          's.listen(0, "127.0.0.1", () => fs.writeFileSync(portFile, String(s.address().port)));',
        ].join('\n'),
      );
      const driver = [
        'set -u',
        'unset HTTPS_PROXY https_proxy HTTP_PROXY http_proxy ALL_PROXY all_proxy',
        'node "$1/upstream.js" pai-qwen4 429 "$1/p0.port" "$1/hits.log" & U0=$!',
        'node "$1/upstream.js" pai-ds-1 429 "$1/p1.port" "$1/hits.log" & U1=$!',
        'node "$1/upstream.js" pai-ds-2 200 "$1/p2.port" "$1/hits.log" & U2=$!',
        'for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$1/p0.port" ] && [ -s "$1/p1.port" ] && [ -s "$1/p2.port" ] && break; sleep 0.2; done',
        'P0="$(cat "$1/p0.port")"; P1="$(cat "$1/p1.port")"; P2="$(cat "$1/p2.port")"',
        'printf \'[{"id":"pai-qwen4","baseUrl":"http://127.0.0.1:%s/v1","apiKey":"k-q","model":"qwen4-35b-a3b","weight":30,"selfHostedOnly":true},{"id":"pai-ds-1","baseUrl":"http://127.0.0.1:%s/v1","apiKey":"k-d1","model":"deepseek-v4.1-flash-1214","weight":35,"selfHostedOnly":true},{"id":"pai-ds-2","baseUrl":"http://127.0.0.1:%s/v1","apiKey":"k-d2","model":"deepseek-v4.1-flash-1214","weight":35,"selfHostedOnly":true},{"id":"bad-model-slot","baseUrl":"http://127.0.0.1:%s/v1","apiKey":"k-bad-secret","model":"bad model with spaces","weight":10,"selfHostedOnly":true}]\' "$P0" "$P1" "$P2" "$P2" > "$1/pool.json"',
        // Run A (SEED=0 -> pai-qwen4): rewrites model to qwen4-35b-a3b and does NOT fail over to deepseek slots.
        'UPSTREAM_POOL_FILE="$1/pool.json" UPSTREAM_POOL_SEED=0 UPSTREAM_POOL_RUNNER_ENV=self-hosted \\',
        '  OPENAI_PROXY_INFO_FILE="$1/info-a" OPENAI_PROXY_MODEL_FILE="$1/model-a" \\',
        '  OPENAI_PROXY_CHAT_ONLY=1 QWEN_PROXY_NONCE=n1 PROXY_TOKEN=t1 node "$1/proxy.js" "$1/px-a.port" 2>"$1/px-a.err" & PXA=$!',
        'for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$1/px-a.port" ] && break; sleep 0.2; done',
        'PA="$(cat "$1/px-a.port")"',
        'echo "model_a=$(cat "$1/model-a")"',
        'echo "code_a=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "authorization: Bearer t1" -H "content-type: application/json" -d \'{"model":"client-default","messages":[]}\' "http://127.0.0.1:$PA/v1/chat/completions")"',
        'kill $PXA 2>/dev/null || true',
        // Run B (SEED=1 -> pai-ds-1): fails over to same-model pai-ds-2 (200), never crosses into pai-qwen4.
        'UPSTREAM_POOL_FILE="$1/pool.json" UPSTREAM_POOL_SEED=1 UPSTREAM_POOL_RUNNER_ENV=self-hosted \\',
        '  OPENAI_PROXY_INFO_FILE="$1/info-b" OPENAI_PROXY_MODEL_FILE="$1/model-b" \\',
        '  OPENAI_PROXY_CHAT_ONLY=1 QWEN_PROXY_NONCE=n2 PROXY_TOKEN=t1 node "$1/proxy.js" "$1/px-b.port" 2>"$1/px-b.err" & PXB=$!',
        'for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$1/px-b.port" ] && break; sleep 0.2; done',
        'PB="$(cat "$1/px-b.port")"',
        'echo "model_b=$(cat "$1/model-b")"',
        'echo "resp_b=$(curl -sS -X POST -H "authorization: Bearer t1" -H "content-type: application/json" -d \'{"model":"deepseek-v4.1-flash-1214","messages":[]}\' "http://127.0.0.1:$PB/v1/chat/completions")"',
        'kill $PXB 2>/dev/null || true',
        // Run C (per_request_seed=1): keeps all model cohorts in shared daemon, still scopes failover per seed's model.
        'UPSTREAM_POOL_FILE="$1/pool.json" OPENAI_PROXY_PER_REQUEST_SEED=1 UPSTREAM_POOL_RUNNER_ENV=self-hosted \\',
        '  OPENAI_PROXY_CHAT_ONLY=1 QWEN_PROXY_NONCE=n3 PROXY_TOKEN=t1 node "$1/proxy.js" "$1/px-c.port" 2>"$1/px-c.err" & PXC=$!',
        'for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$1/px-c.port" ] && break; sleep 0.2; done',
        'PC="$(cat "$1/px-c.port")"',
        'echo "code_c0=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "authorization: Bearer t1" -H "x-qwen-pool-seed: 0" -H "content-type: application/json" -d \'{"model":"client-default","messages":[]}\' "http://127.0.0.1:$PC/v1/chat/completions")"',
        'echo "resp_c1=$(curl -sS -X POST -H "authorization: Bearer t1" -H "x-qwen-pool-seed: 1" -H "content-type: application/json" -d \'{"model":"deepseek-v4.1-flash-1214","messages":[]}\' "http://127.0.0.1:$PC/v1/chat/completions")"',
        'kill $U0 $U1 $U2 $PXC 2>/dev/null || true',
      ].join('\n');
      const out = spawnSync('bash', ['-c', driver, '_', dir], {
        encoding: 'utf8',
        timeout: 30000,
      }).stdout;
      expect(out).toContain('model_a=qwen4-35b-a3b');
      expect(out).toContain('code_a=429');
      expect(out).toContain('model_b=deepseek-v4.1-flash-1214');
      expect(out).toContain('resp_b={"ok":"pai-ds-2"}');
      expect(out).toContain('code_c0=429');
      expect(out).toContain('resp_c1={"ok":"pai-ds-2"}');
      expect(readFileSync(join(dir, 'px-c.err'), 'utf8')).toContain(
        'upstreams=3 (pai-qwen4,pai-ds-1,pai-ds-2) per_request_seed=1',
      );
      expect(readFileSync(join(dir, 'info-a'), 'utf8')).toContain(
        'pool:pai-qwen4(1/3)@127.0.0.1 model=qwen4-35b-a3b',
      );
      expect(readFileSync(join(dir, 'info-b'), 'utf8')).toContain(
        'pool:pai-ds-1(2/3)@127.0.0.1 model=deepseek-v4.1-flash-1214',
      );
      const errLog = readFileSync(join(dir, 'px-a.err'), 'utf8');
      expect(errLog).toContain(
        'skipping pool entry #4 id=bad-model-slot reason=invalid_model',
      );
      expect(errLog).not.toContain('k-bad-secret');
      const hits = readFileSync(join(dir, 'hits.log'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(hits).toEqual([
        { label: 'pai-qwen4', model: 'qwen4-35b-a3b' },
        { label: 'pai-ds-1', model: 'deepseek-v4.1-flash-1214' },
        { label: 'pai-ds-2', model: 'deepseek-v4.1-flash-1214' },
        { label: 'pai-qwen4', model: 'qwen4-35b-a3b' },
        { label: 'pai-ds-1', model: 'deepseek-v4.1-flash-1214' },
        { label: 'pai-ds-2', model: 'deepseek-v4.1-flash-1214' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('probes only one earliest-thaw slot per retry when all upstreams are cooling', () => {
    const proxyCode = readFileSync(
      '.github/scripts/ci/review-openai-proxy.cjs',
      'utf8',
    );
    const dir = mkdtempSync(join(tmpdir(), 'verify-proxy-cooling-probe-'));
    try {
      writeFileSync(join(dir, 'proxy.js'), proxyCode);
      writeFileSync(
        join(dir, 'upstream.js'),
        [
          "const http = require('node:http');",
          "const fs = require('node:fs');",
          'const id = process.argv[2];',
          'const portFile = process.argv[3];',
          'const logFile = process.argv[4];',
          'const okOnHit = Number(process.argv[5] || 0);',
          'let hits = 0;',
          'const s = http.createServer((req, res) => {',
          '  req.resume();',
          '  req.on("end", () => {',
          '    hits++;',
          '    fs.appendFileSync(logFile, id + "\\n");',
          '    if (okOnHit > 0 && hits >= okOnHit) { res.writeHead(200); res.end("ok"); return; }',
          '    res.writeHead(429); res.end("rate limit");',
          '  });',
          '});',
          's.listen(0, "127.0.0.1", () => fs.writeFileSync(portFile, String(s.address().port)));',
        ].join('\n'),
      );
      const driver = [
        'set -u',
        'unset HTTPS_PROXY https_proxy HTTP_PROXY http_proxy ALL_PROXY all_proxy',
        'node "$1/upstream.js" s1 "$1/p1.port" "$1/hits.log" 0 & U1=$!',
        'node "$1/upstream.js" s2 "$1/p2.port" "$1/hits.log" 2 & U2=$!',
        'node "$1/upstream.js" s3 "$1/p3.port" "$1/hits.log" 0 & U3=$!',
        'for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$1/p1.port" ] && [ -s "$1/p2.port" ] && [ -s "$1/p3.port" ] && break; sleep 0.2; done',
        'P1="$(cat "$1/p1.port")"; P2="$(cat "$1/p2.port")"; P3="$(cat "$1/p3.port")"',
        'printf \'[{"id":"s1","baseUrl":"http://127.0.0.1:%s/v1","apiKey":"k1","weight":10},{"id":"s2","baseUrl":"http://127.0.0.1:%s/v1","apiKey":"k2","weight":10},{"id":"s3","baseUrl":"http://127.0.0.1:%s/v1","apiKey":"k3","weight":10}]\' "$P1" "$P2" "$P3" > "$1/pool.json"',
        'UPSTREAM_POOL_FILE="$1/pool.json" UPSTREAM_POOL_SEED=0 UPSTREAM_POOL_RUNNER_ENV=self-hosted \\',
        '  OPENAI_PROXY_COOLDOWN_MS=60000 PROXY_TOKEN=t1 node "$1/proxy.js" "$1/px.port" & PX=$!',
        'for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$1/px.port" ] && break; sleep 0.2; done',
        'P="$(cat "$1/px.port")"',
        // Turn 1: all 3 ready -> fails over s1 -> s2 -> s3 (3 hits, all enter cooldown).
        'echo "c1=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "authorization: Bearer t1" -d "{}" "http://127.0.0.1:$P/chat/completions")"',
        // Turn 2: all 3 cooling -> probes only s1 (1 hit, not 3), rotates s1 cooldown to back.
        'sleep 0.05',
        'echo "c2=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "authorization: Bearer t1" -d "{}" "http://127.0.0.1:$P/chat/completions")"',
        // Turn 3: all 3 cooling -> probes only s2 (1 hit), s2 recovers with 200 and clears cooldown.
        'sleep 0.05',
        'echo "c3=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "authorization: Bearer t1" -d "{}" "http://127.0.0.1:$P/chat/completions")"',
        // Turn 4: s2 is now ready and sticky -> stays on s2.
        'echo "c4=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "authorization: Bearer t1" -d "{}" "http://127.0.0.1:$P/chat/completions")"',
        'kill $U1 $U2 $U3 $PX 2>/dev/null || true',
      ].join('\n');
      const out = spawnSync('bash', ['-c', driver, '_', dir], {
        encoding: 'utf8',
        timeout: 30000,
      }).stdout;
      expect(out).toContain('c1=429');
      expect(out).toContain('c2=429');
      expect(out).toContain('c3=200');
      expect(out).toContain('c4=200');
      const hits = readFileSync(join(dir, 'hits.log'), 'utf8')
        .trim()
        .split('\n');
      expect(hits).toEqual(['s1', 's2', 's3', 's1', 's2', 's2']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports two-hop zero-key host pool daemon with PROXY_TOKEN_FILE, per-request PR seeding, and shared 429 cooldown', () => {
    const proxyCode = readFileSync(
      '.github/scripts/ci/review-openai-proxy.cjs',
      'utf8',
    );
    const dir = mkdtempSync(join(tmpdir(), 'fork-host-pool-test-'));
    try {
      writeFileSync(join(dir, 'proxy.js'), proxyCode);
      writeFileSync(join(dir, 'host-token'), 'host-bridge-secret-token\n', {
        mode: 0o600,
      });
      writeFileSync(
        join(dir, 'upstreams.js'),
        [
          "const http = require('node:http');",
          "const fs = require('node:fs');",
          'const slotId = process.argv[2];',
          'const modeFile = process.argv[3];',
          'const portFile = process.argv[4];',
          'const logFile = process.argv[5];',
          'const s = http.createServer((req, res) => {',
          '  let b = "";',
          '  req.on("data", (c) => (b += c));',
          '  req.on("end", () => {',
          '    const mode = fs.existsSync(modeFile) ? fs.readFileSync(modeFile, "utf8").trim() : "ok";',
          '    fs.appendFileSync(logFile, JSON.stringify({ slotId, url: req.url, auth: req.headers.authorization, seedHdr: req.headers["x-qwen-pool-seed"] || null, mode }) + "\\n");',
          '    if (mode === "429") { res.writeHead(429); res.end("rate limit"); return; }',
          '    res.writeHead(200, { "content-type": "application/json" });',
          '    res.end(JSON.stringify({ slot: slotId }));',
          '  });',
          '});',
          's.listen(0, "127.0.0.1", () => fs.writeFileSync(portFile, String(s.address().port)));',
        ].join('\n'),
      );
      const driver = [
        'set -u',
        'unset HTTPS_PROXY https_proxy HTTP_PROXY http_proxy ALL_PROXY all_proxy',
        'node "$1/upstreams.js" slot-a "$1/a.mode" "$1/pa.port" "$1/hits.log" & UA=$!',
        'node "$1/upstreams.js" slot-b "$1/b.mode" "$1/pb.port" "$1/hits.log" & UB=$!',
        'for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$1/pa.port" ] && [ -s "$1/pb.port" ] && break; sleep 0.2; done',
        'PA="$(cat "$1/pa.port")"; PB="$(cat "$1/pb.port")"',
        'printf \'[{"id":"slot-a","baseUrl":"http://127.0.0.1:%s/api/predict/pai/v1","apiKey":"real-key-a","weight":50,"selfHostedOnly":true},{"id":"slot-b","baseUrl":"http://127.0.0.1:%s/compatible-mode/v1","apiKey":"real-key-b","weight":50,"selfHostedOnly":true}]\' "$PA" "$PB" > "$1/pool.json"',
        // Hop 2: host-side multi-tenant pool daemon using PROXY_TOKEN_FILE + OPENAI_PROXY_PER_REQUEST_SEED=1
        'PROXY_TOKEN_FILE="$1/host-token" UPSTREAM_POOL_FILE="$1/pool.json" \\',
        '  UPSTREAM_POOL_RUNNER_ENV=self-hosted OPENAI_PROXY_PER_REQUEST_SEED=1 \\',
        '  OPENAI_PROXY_COOLDOWN_MS=30000 OPENAI_PROXY_PORT=0 OPENAI_PROXY_PORT_FILE="$1/host.port" \\',
        '  node "$1/proxy.js" & HOST_PID=$!',
        'for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$1/host.port" ] && break; sleep 0.2; done',
        'HP="$(cat "$1/host.port")"',
        // Unauthenticated container without token gets 401
        'echo "unauth_status=$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "content-type: application/json" -d "{}" "http://127.0.0.1:$HP/chat/completions")"',
        // Hop 1a (PR 100 -> seed 100 -> slot-a) and Hop 1b (PR 101 -> seed 101 -> slot-b)
        'PROXY_TOKEN=tok-100 UPSTREAM_API_KEY_FILE="$1/host-token" UPSTREAM_BASE_URL="http://127.0.0.1:$HP" \\',
        '  UPSTREAM_POOL_SEED=100 OPENAI_PROXY_FORWARD_SEED=1 QWEN_PROXY_NONCE=n100 \\',
        '  OPENAI_PROXY_PORT=0 OPENAI_PROXY_PORT_FILE="$1/p100.port" node "$1/proxy.js" & P100_PID=$!',
        'PROXY_TOKEN=tok-101 UPSTREAM_API_KEY_FILE="$1/host-token" UPSTREAM_BASE_URL="http://127.0.0.1:$HP" \\',
        '  UPSTREAM_POOL_SEED=101 OPENAI_PROXY_FORWARD_SEED=1 QWEN_PROXY_NONCE=n101 \\',
        '  OPENAI_PROXY_PORT=0 OPENAI_PROXY_PORT_FILE="$1/p101.port" node "$1/proxy.js" & P101_PID=$!',
        'for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$1/p100.port" ] && [ -s "$1/p101.port" ] && break; sleep 0.2; done',
        'P100="$(cat "$1/p100.port")"; P101="$(cat "$1/p101.port")"',
        'echo "health100=$(curl -fsS "http://127.0.0.1:$P100/__health")"',
        // Two concurrent PRs route to distinct slots
        'echo "pr100_t1=$(curl -fsS -X POST -H "authorization: Bearer tok-100" -H "content-type: application/json" -d "{}" "http://127.0.0.1:$P100/v1/chat/completions")"',
        'echo "pr101_t1=$(curl -fsS -X POST -H "authorization: Bearer tok-101" -H "content-type: application/json" -d "{}" "http://127.0.0.1:$P101/v1/responses")"',
        // Now slot-a returns 429: PR 100 fails over to slot-b AND PR 102 (even seed -> slot-a) skips cooling slot-a directly
        'echo 429 > "$1/a.mode"',
        'echo "pr100_t2=$(curl -fsS -X POST -H "authorization: Bearer tok-100" -H "content-type: application/json" -d "{}" "http://127.0.0.1:$P100/v1/chat/completions")"',
        'echo "pr102_t1=$(curl -fsS -X POST -H "authorization: Bearer host-bridge-secret-token" -H "x-qwen-pool-seed: 102" -H "content-type: application/json" -d "{}" "http://127.0.0.1:$HP/v1/chat/completions")"',
        'kill $UA $UB $HOST_PID $P100_PID $P101_PID 2>/dev/null || true',
      ].join('\n');
      const out = spawnSync('bash', ['-c', driver, '_', dir], {
        encoding: 'utf8',
        timeout: 60000,
      }).stdout;
      expect(out).toContain('unauth_status=401');
      expect(out).toContain('health100=n100');
      expect(out).toContain('pr100_t1={"slot":"slot-a"}');
      expect(out).toContain('pr101_t1={"slot":"slot-b"}');
      expect(out).toContain('pr100_t2={"slot":"slot-b"}');
      expect(out).toContain('pr102_t1={"slot":"slot-b"}');
      const hits = readFileSync(join(dir, 'hits.log'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(hits).toEqual([
        {
          slotId: 'slot-a',
          url: '/api/predict/pai/v1/chat/completions',
          auth: 'Bearer real-key-a',
          seedHdr: null,
          mode: 'ok',
        },
        {
          slotId: 'slot-b',
          url: '/compatible-mode/v1/responses',
          auth: 'Bearer real-key-b',
          seedHdr: null,
          mode: 'ok',
        },
        {
          slotId: 'slot-a',
          url: '/api/predict/pai/v1/chat/completions',
          auth: 'Bearer real-key-a',
          seedHdr: null,
          mode: '429',
        },
        {
          slotId: 'slot-b',
          url: '/compatible-mode/v1/chat/completions',
          auth: 'Bearer real-key-b',
          seedHdr: null,
          mode: 'ok',
        },
        {
          // PR 102 skipped cooling slot-a without wasting a request on it!
          slotId: 'slot-b',
          url: '/compatible-mode/v1/chat/completions',
          auth: 'Bearer real-key-b',
          seedHdr: null,
          mode: 'ok',
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('closes stalled slowloris header connections promptly in multi-tenant per-request-seed mode', () => {
    const proxyCode = readFileSync(
      '.github/scripts/ci/review-openai-proxy.cjs',
      'utf8',
    );
    const dir = mkdtempSync(join(tmpdir(), 'fork-host-slowloris-test-'));
    try {
      writeFileSync(join(dir, 'proxy.js'), proxyCode);
      writeFileSync(
        join(dir, 'probe.js'),
        [
          "const net = require('node:net');",
          'const port = Number(process.argv[2]);',
          'const start = Date.now();',
          'const sock = net.createConnection({ host: "127.0.0.1", port }, () => {',
          '  sock.write("POST /v1/chat/completions HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\n");',
          '});',
          'let data = "";',
          'sock.on("data", (c) => { data += c.toString("utf8"); });',
          'sock.on("close", () => {',
          '  console.log(JSON.stringify({ elapsedMs: Date.now() - start, statusLine: data.split("\\r\\n")[0] || "" }));',
          '  process.exit(0);',
          '});',
          'setTimeout(() => { console.log("TIMED_OUT"); process.exit(1); }, 4000);',
        ].join('\n'),
      );
      const driver = [
        'set -u',
        'unset HTTPS_PROXY https_proxy HTTP_PROXY http_proxy ALL_PROXY all_proxy',
        'PROXY_TOKEN=t1 UPSTREAM_API_KEY=k1 UPSTREAM_BASE_URL=http://127.0.0.1:9/v1 \\',
        '  OPENAI_PROXY_PER_REQUEST_SEED=1 OPENAI_PROXY_HEADERS_TIMEOUT_MS=250 \\',
        '  OPENAI_PROXY_KEEP_ALIVE_TIMEOUT_MS=100 OPENAI_PROXY_PORT=0 \\',
        '  OPENAI_PROXY_PORT_FILE="$1/px.port" node "$1/proxy.js" & PX=$!',
        'for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$1/px.port" ] && break; sleep 0.1; done',
        'P="$(cat "$1/px.port")"',
        'node "$1/probe.js" "$P"',
        'kill $PX 2>/dev/null || true',
      ].join('\n');
      const res = spawnSync('bash', ['-c', driver, '_', dir], {
        encoding: 'utf8',
        timeout: 15000,
      });
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout.trim());
      expect(parsed.elapsedMs).toBeLessThan(3000);
      expect(parsed.statusLine).toContain('408');

      // Clamps oversized OPENAI_PROXY_HEADERS_TIMEOUT_MS (> Node's 300s requestTimeout)
      // instead of crashing with RangeError on startup, and keeps single-run mode untouched.
      const guardDriver = [
        'set -u',
        'unset HTTPS_PROXY https_proxy HTTP_PROXY http_proxy ALL_PROXY all_proxy',
        // 1. Oversized headersTimeout (> 300000ms) must clamp + warn + start cleanly
        'PROXY_TOKEN=t1 UPSTREAM_API_KEY=k1 UPSTREAM_BASE_URL=http://127.0.0.1:9/v1 \\',
        '  OPENAI_PROXY_PER_REQUEST_SEED=1 OPENAI_PROXY_HEADERS_TIMEOUT_MS=300001 \\',
        '  OPENAI_PROXY_PORT=0 OPENAI_PROXY_PORT_FILE="$1/clamp.port" \\',
        '  node "$1/proxy.js" 2>"$1/clamp.err" & P1=$!',
        'for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$1/clamp.port" ] && break; sleep 0.1; done',
        'C_PORT="$(cat "$1/clamp.port" 2>/dev/null || true)"',
        'echo "clamp_health=$(curl -fsS "http://127.0.0.1:$C_PORT/__health")"',
        'kill $P1 2>/dev/null || true; wait $P1 2>/dev/null || true',
        // 2. Keep-alive timeout clamped below a sub-second headersTimeout without explicit keepAlive override
        'PROXY_TOKEN=t1 UPSTREAM_API_KEY=k1 UPSTREAM_BASE_URL=http://127.0.0.1:9/v1 \\',
        '  OPENAI_PROXY_PER_REQUEST_SEED=1 OPENAI_PROXY_HEADERS_TIMEOUT_MS=250 \\',
        '  OPENAI_PROXY_PORT=0 OPENAI_PROXY_PORT_FILE="$1/ka.port" \\',
        '  node "$1/proxy.js" & P2=$!',
        'for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$1/ka.port" ] && break; sleep 0.1; done',
        'KA_PORT="$(cat "$1/ka.port")"',
        'echo "ka_probe=$(node "$1/probe.js" "$KA_PORT")"',
        'kill $P2 2>/dev/null || true; wait $P2 2>/dev/null || true',
        // 3. Single-run mode (without OPENAI_PROXY_PER_REQUEST_SEED=1) ignores headersTimeout override
        'PROXY_TOKEN=t1 UPSTREAM_API_KEY=k1 UPSTREAM_BASE_URL=http://127.0.0.1:9/v1 \\',
        '  OPENAI_PROXY_HEADERS_TIMEOUT_MS=250 OPENAI_PROXY_PORT=0 \\',
        '  OPENAI_PROXY_PORT_FILE="$1/single.port" node "$1/proxy.js" & P3=$!',
        'for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$1/single.port" ] && break; sleep 0.1; done',
        'S_PORT="$(cat "$1/single.port")"',
        'node -e \'const net=require("node:net");const s=net.createConnection({host:"127.0.0.1",port:Number(process.argv[1])},()=>{s.write("POST /v1/chat/completions HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\n");});let closed=false;s.on("close",()=>{closed=true;});setTimeout(()=>{console.log("single_open="+(!closed));s.destroy();process.exit(0);},600);\' "$S_PORT"',
        'kill $P3 2>/dev/null || true; wait $P3 2>/dev/null || true',
      ].join('\n');
      const guardRes = spawnSync('bash', ['-c', guardDriver, '_', dir], {
        encoding: 'utf8',
        timeout: 15000,
      });
      expect(guardRes.status).toBe(0);
      expect(guardRes.stdout).toContain('clamp_health=ok');
      expect(guardRes.stdout).toContain('single_open=true');
      expect(guardRes.stdout).toContain('"statusLine":"HTTP/1.1 408');
      expect(readFileSync(join(dir, 'clamp.err'), 'utf8')).toContain(
        'clamping OPENAI_PROXY_HEADERS_TIMEOUT_MS=300001 to 300000',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
