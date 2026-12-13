/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Real-environment terminal gate for the verify-verdict marker: the unmodified
// publish-verify and cancel-finalize step scripts run under real bash, real jq,
// real node and the REAL gh CLI over TLS against a local GitHub-API-compatible
// HTTPS server. Only the GitHub HTTP boundary is local; everything else is the
// production execution path. A read-only arm additionally feeds real published
// verify comments (old header format, no verdict line) through the existing
// header parsers to prove backward compatibility.
//
// The step scripts must run ASYNC: the HTTPS server lives in this process, so a
// synchronous spawn would block the event loop and deadlock the TLS handshake.

import { spawn, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  ALL_GREEN,
  TERMINAL_BRANCH_CASES,
  assertVerdictHeader,
  publishScript,
  rawWorkflow,
  verdictMarker,
} from './verify-publish-harness.js';

const hasGh = spawnSync('gh', ['--version'], { stdio: 'ignore' }).status === 0;
const hasOpenssl =
  spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0;
const ghAuthed =
  hasGh &&
  spawnSync('gh', ['auth', 'status'], { stdio: 'ignore' }).status === 0;

const cancelDoc = parse(
  readFileSync('.github/workflows/qwen-verify-cancel-on-close.yml', 'utf8'),
);
const finalizeRun = cancelDoc.jobs['cancel-verify'].steps[1].run;
const sweepRun = cancelDoc.jobs['cancel-verify'].steps[0].run;
const triageDoc = parse(rawWorkflow);
const resolvePrRun = triageDoc.jobs.verify.steps.find((s) => s.id === 'pr').run;
const deepenRun = triageDoc.jobs.verify.steps.find(
  (s) => s.name === 'Deepen history for the verify round',
).run;

const run = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, { ...opts, env: opts.env || process.env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (code) => resolve({ status: code, stdout, stderr }));
  });

// jq programs are fed through a file redirect so the async runner never needs
// a stdin pipe (which would keep the child alive after close). The program is
// single-quoted for the shell: double quotes would let bash expand $m/$bot/etc.
const shq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const jqFile = (program, args, payloadFile) =>
  run('bash', [
    '-c',
    `jq ${args.map((a) => shq(a)).join(' ')} ${shq(program)} < ${shq(payloadFile)}`,
  ]);

function startApi(dir) {
  const gen = spawnSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      join(dir, 'key.pem'),
      '-out',
      join(dir, 'ca.pem'),
      '-days',
      '2',
      '-nodes',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'ignore' },
  );
  expect(gen.status, 'openssl cert generation').toBe(0);
  const state = {
    comments: [],
    posts: [],
    patches: [],
    writes: [],
    prState: 'open',
    runStatus: 'completed',
    nextId: 900,
  };
  const server = createServer(
    {
      key: readFileSync(join(dir, 'key.pem')),
      cert: readFileSync(join(dir, 'ca.pem')),
    },
    (req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const url = req.url || '';
        const send = (code, obj) => {
          res.writeHead(code, { 'content-type': 'application/json' });
          res.end(JSON.stringify(obj));
        };
        const body = raw ? JSON.parse(raw) : {};
        if (url.startsWith('/api/v3/user'))
          return send(200, { login: 'qwen-code-ci-bot' });
        const commentId = url.match(/issues\/comments\/(\d+)/);
        if (commentId && req.method === 'PATCH') {
          state.patches.push({ id: commentId[1], body: body.body });
          state.writes.push({ id: commentId[1], body: body.body });
          const found = state.comments.find(
            (c) => String(c.id) === commentId[1],
          );
          if (found) found.body = body.body;
          return send(200, { id: Number(commentId[1]) });
        }
        if (commentId) {
          const found = state.comments.find(
            (c) => String(c.id) === commentId[1],
          );
          return send(200, found || { body: '' });
        }
        if (url.includes('/issues/') && url.includes('/comments')) {
          if (req.method === 'POST') {
            const id = state.nextId++;
            state.comments.push({
              id,
              user: { login: 'qwen-code-ci-bot' },
              body: body.body,
            });
            state.posts.push({ id, body: body.body });
            state.writes.push({ id, body: body.body });
            return send(201, { id });
          }
          return send(200, state.comments);
        }
        if (url.includes('/pulls/')) return send(200, { state: state.prState });
        if (url.includes('/actions/runs/'))
          return send(200, { status: state.runStatus });
        return send(404, { message: 'unhandled ' + url });
      });
    },
  );
  server.listen(0, '127.0.0.1');
  return { server, state };
}

const ghEnv = (dir, port, extra = {}) => {
  const env = { ...process.env };
  // The host session may carry proxy variables; the local API must be direct.
  for (const k of [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
  ])
    delete env[k];
  return {
    ...env,
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    GH_HOST: `127.0.0.1:${port}`,
    GH_TOKEN: 'rig-token',
    GH_ENTERPRISE_TOKEN: 'rig-token',
    SSL_CERT_FILE: join(dir, 'ca.pem'),
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    ...extra,
  };
};

function seedArtifacts(dir, row) {
  const art = join(dir, 'work', 'verify-results', 'prA-verify-1');
  mkdirSync(art, { recursive: true });
  const [, , env] = row;
  rmSync(join(art, 'verdict.txt'), { force: true });
  if (env.AGENT_VERDICT)
    writeFileSync(join(art, 'verdict.txt'), `${env.AGENT_VERDICT}\n`);
  writeFileSync(join(art, 'assertions.json'), env.ASSERTIONS_JSON || ALL_GREEN);
  rmSync(join(art, 'report.md'), { force: true });
  if (!env.NO_REPORT) writeFileSync(join(art, 'report.md'), '## real report\n');
  writeFileSync(
    join(dir, 'work', 'verify-results', 'prepare.log'),
    'npm ERR boom\n',
  );
}

describe('verify-verdict real gh terminal gate', () => {
  it.skipIf(!hasGh || !hasOpenssl)(
    'drives the unmodified publisher and finalizer through real gh over TLS',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'verify-verdict-real-gh-'));
      const { server, state } = startApi(dir);
      await new Promise((r) => server.once('listening', r));
      const port = server.address().port;
      try {
        const summary = join(dir, 'summary.md');
        const wanted = [
          'passed:merge_ready',
          'passed_with_findings:findings',
          'failed:findings',
          'failed:blocked',
          'inconclusive:inconclusive',
          'incomplete:cancelled',
          'incomplete:timeout',
          'incomplete:infra_error',
          'incomplete:unavailable',
          'incomplete:skipped',
          'failed:build_failed',
          'failed:flaky',
        ];
        const seen = new Set();
        for (const row of TERMINAL_BRANCH_CASES) {
          const verdict = row[3];
          if (!wanted.includes(verdict) || seen.has(verdict)) continue;
          seen.add(verdict);
          seedArtifacts(dir, row);
          const res = await run('bash', ['-c', publishScript()], {
            cwd: join(dir, 'work'),
            env: ghEnv(dir, port, {
              RUNNER_TEMP: dir,
              GITHUB_REPOSITORY: 'QwenLM/qwen-code',
              GITHUB_STEP_SUMMARY: summary,
              GITHUB_RUN_ID: '42',
              GITHUB_RUN_ATTEMPT: '1',
              PR_NUMBER: '7999',
              RUN_URL: 'https://github.com/QwenLM/qwen-code/actions/runs/42',
              VERIFY_RESULT: 'success',
              DOWNLOAD_OUTCOME: 'success',
              VERDICT: 'pass',
              FLAKE_VERDICT: 'pass',
              SKIP_REASON: '',
              PREPARE_FAILURE_PHASE: '',
              VERIFY_HEAD_OID: '',
              VERIFY_PR_CHECK: join(
                process.cwd(),
                'scripts',
                'verify-pr-check.mjs',
              ),
              VERIFY_REPORT_SANITIZER: join(
                process.cwd(),
                'scripts',
                'verify-pr-sanitize-report.mjs',
              ),
              ...row[2],
            }),
          });
          expect(res.status, `${verdict}: ${res.stderr}`).toBe(0);
          // The publisher adopts its own earlier comment for the same run
          // marker, so the terminal body may arrive as PATCH rather than POST.
          const posted = state.writes[state.writes.length - 1];
          expect(posted, verdict).toBeTruthy();
          const lines = assertVerdictHeader(posted.body, verdict, row[4]);
          expect(lines[lines.length - 1]).toBe(verdictMarker(verdict));
        }
        expect(seen.size).toBe(12);

        // Close-time finalizer: seed a live running receipt, close the PR, and
        // let the real step replace it through real gh PATCH.
        state.prState = 'closed';
        state.comments.length = 0;
        state.posts.length = 0;
        state.patches.length = 0;
        state.writes.length = 0;
        state.comments.push({
          id: 101,
          user: { login: 'qwen-code-review-bot' },
          body: '<!-- qwen-triage:verify -->\n<!-- qwen-triage:verify-state=running -->\n<!-- qwen-triage:verify-run=42 -->\n\nrunning',
        });
        const ids = join(dir, 'ids.txt');
        writeFileSync(ids, '42\n');
        const fin = await run('bash', ['-c', finalizeRun], {
          cwd: dir,
          env: ghEnv(dir, port, {
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            GITHUB_STEP_SUMMARY: summary,
            PR_NUMBER: '7999',
            VERIFY_BOT_LOGIN: 'qwen-code-review-bot',
            FINALIZE_IDS: ids,
            RUN_URL_BASE: 'https://github.com/QwenLM/qwen-code/actions/runs',
          }),
        });
        expect(fin.status, fin.stderr).toBe(0);
        expect(state.patches).toHaveLength(1);
        const finalized = state.patches[0].body;
        expect(finalized.split('\n\n')[0].split('\n')).toEqual([
          '<!-- qwen-triage:verify -->',
          '<!-- qwen-triage:verify-run=42 -->',
          verdictMarker('incomplete:cancelled'),
        ]);
        const source2Jq = sweepRun.match(
          /jq -sr --arg bot "\$VERIFY_BOT_LOGIN"\s*\\\s*'([\s\S]*?)'/,
        )?.[1];
        expect(source2Jq).toBeTruthy();
        const payloadFile = join(dir, 'comments.json');
        writeFileSync(payloadFile, JSON.stringify(state.comments));
        const s2 = await jqFile(
          source2Jq,
          ['-sr', '--arg', 'bot', 'qwen-code-review-bot'],
          payloadFile,
        );
        expect(s2.status, s2.stderr).toBe(0);
        expect(s2.stdout.trim()).toBe('');
      } finally {
        server.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    180000,
  );

  it.skipIf(!ghAuthed)(
    'feeds real published verify comments through the existing header parsers',
    async () => {
      const res = await run('gh', [
        'api',
        'repos/QwenLM/qwen-code/issues/18614/comments?per_page=100',
        '--jq',
        '[.[] | select((.body // "") | startswith("<!-- qwen-triage:verify -->")) | {id, user, body}]',
      ]);
      expect(res.status, res.stderr).toBe(0);
      const real = JSON.parse(res.stdout);
      expect(real.length).toBeGreaterThan(0);
      const ownMetaJq = resolvePrRun.match(/OWN_META_JQ='([\s\S]*?)'/)?.[1];
      expect(ownMetaJq).toBeTruthy();
      for (const c of real) {
        const pf = join(tmpdir(), `real-payload-${c.id}.json`);
        writeFileSync(pf, JSON.stringify([c]));
        const r1 = await jqFile(
          ownMetaJq,
          [
            '-rs',
            '--arg',
            'm',
            '<!-- qwen-triage:verify -->',
            '--arg',
            's',
            '<!-- qwen-triage:verify-state=running -->',
            '--arg',
            'run',
            `<!-- qwen-triage:verify-run=${c.id} -->`,
            '--arg',
            'sub',
            '<!-- qwen-triage:verify-substantive -->',
            '--arg',
            'bot',
            c.user.login,
          ],
          pf,
        );
        expect(r1.status, r1.stderr).toBe(0);
        const prev = join(tmpdir(), `real-prev-${c.id}.md`);
        writeFileSync(prev, c.body);
        const sedMatch = deepenRun.match(
          /prev="\$\((sed -n '1,\/\^\$\/p'[\s\S]*?sed -n 1p)\)"/,
        )?.[1];
        expect(sedMatch).toBeTruthy();
        const sedCmd = sedMatch.replace(
          '"$RUNNER_TEMP/verify-context/previous-report.md"',
          JSON.stringify(prev),
        );
        const r2 = await run('bash', ['-euo', 'pipefail', '-c', sedCmd]);
        expect(r2.status, r2.stderr).toBe(0);
        expect(r2.stdout.trim()).toMatch(/^([0-9a-f]{40})?$/);
        rmSync(prev, { force: true });
        rmSync(pf, { force: true });
      }
    },
    90000,
  );
});
