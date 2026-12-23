/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stepIn } from './verify-publish-harness.js';

describe('qwen-triage verify multi-upstream OpenAI pool', () => {
  it('routes verify proxy through multi-upstream pool and fails over on 429 across distinct base paths', () => {
    const runStep = stepIn('verify', 'Run verification agent');
    expect(runStep).toContain('UPSTREAM_POOL_FILE="$pool_file"');
    expect(runStep).toContain('UPSTREAM_POOL_OFFSET="half"');
    expect(runStep).toContain('OPENAI_PROXY_CHAT_ONLY=1');
    expect(runStep).toContain(
      'git cat-file blob "$BASE_OID:.github/scripts/ci/review-openai-proxy.cjs" > "$proxy_script"',
    );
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
});
