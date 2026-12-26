/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Real-environment terminal gate for the verify-verdict marker: the unmodified
// publish-verify and cancel-finalize step scripts run under real bash, real jq,
// real node and the REAL gh CLI over TLS against a local GitHub-API-compatible
// HTTPS server. Only the GitHub HTTP boundary is local; everything else is the
// production execution path.
//
// Two portability contracts are pinned here:
// 1. Filename ends in `-workflow.test.js` so scripts/tests/vitest.config.ts's
//    win32 exclude glob (`scripts/tests/qwen-*-workflow.test.js`) covers it.
// 2. TLS material is synthesized in-process via node:crypto (no external
//    `openssl -addext` hazard on macOS LibreSSL), and trust is probed once
//    through the real `gh` client in beforeAll: on darwin, Go's root_darwin.go
//    ignores SSL_CERT_FILE so the probe reports untrusted and the TLS arm
//    skips cleanly instead of failing the macOS scripts shard.
//
// The step scripts must run ASYNC: the HTTPS server lives in this process, so a
// synchronous spawn would block the event loop and deadlock the TLS handshake.

import { spawn } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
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
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  ALL_GREEN,
  DEFAULT_REPORT,
  FLAKY_MARK,
  HEADER_COMMENT_RE,
  TERMINAL_BRANCH_CASES,
  assertVerdictHeader,
  publishScript,
  REVIEW_STUB_SHA,
  rawPreflightWorkflow,
  rawWorkflow,
  verdictMarker,
  writeReviewStateStub,
} from './verify-publish-harness.js';

const LEGACY_FIXTURE_PATH =
  'scripts/tests/verify-published-comments-legacy.fixture.json';

const cancelDoc = parse(
  readFileSync('.github/workflows/qwen-verify-cancel-on-close.yml', 'utf8'),
);
const finalizeRun = cancelDoc.jobs['cancel-verify'].steps[1].run;
const sweepRun = cancelDoc.jobs['cancel-verify'].steps[0].run;
const triageDoc = parse(rawWorkflow);
const preflightDoc = parse(rawPreflightWorkflow);
// PR resolution, and its OWN_META_JQ parser, moved to the trusted pre-flight.
const resolvePrRun = preflightDoc.jobs.preflight.steps.find(
  (s) => s.id === 'pr',
).run;
const deepenRun = triageDoc.jobs.verify.steps.find(
  (s) => s.name === 'Deepen history for the verify round',
).run;
const publishRun = triageDoc.jobs['publish-verify'].steps.find(
  (s) => s.name === 'Post verification report comment',
).run;

const run = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, { ...opts, env: opts.env || process.env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) =>
      resolve({ status: -1, stdout, stderr: `${stderr}\n${err.message}` }),
    );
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

function derLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let value = length;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  return Buffer.concat([
    Buffer.from([tag]),
    derLength(content.length),
    content,
  ]);
}

const derSequence = (items) => derTag(0x30, Buffer.concat(items));
const derSet = (items) => derTag(0x31, Buffer.concat(items));
const derBitString = (content) =>
  derTag(0x03, Buffer.concat([Buffer.from([0x00]), content]));

function derInteger(bytes) {
  const needsZero = (bytes[0] & 0x80) !== 0;
  return derTag(0x02, Buffer.from(needsZero ? [0x00, ...bytes] : bytes));
}

function derOid(oid) {
  const parts = oid.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i];
    const encoded = [val & 0x7f];
    val >>= 7;
    while (val > 0) {
      encoded.unshift((val & 0x7f) | 0x80);
      val >>= 7;
    }
    out.push(...encoded);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtcTime(date) {
  const pad2 = (n) => String(n).padStart(2, '0');
  const yy = pad2(date.getUTCFullYear() % 100);
  const formatted = `${yy}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(formatted, 'ascii'));
}

// Synthesize an ephemeral self-signed CA certificate with SAN IP:127.0.0.1
// entirely via node:crypto, avoiding OpenSSL vs LibreSSL `-addext` divergence.
function createEphemeralLoopbackTlsMaterial() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const sha256WithRsaAlg = derSequence([
    derOid('1.2.840.113549.1.1.11'),
    Buffer.from([0x05, 0x00]),
  ]);
  const cnName = derSequence([
    derSet([
      derSequence([
        derOid('2.5.4.3'),
        derTag(0x0c, Buffer.from('127.0.0.1', 'utf8')),
      ]),
    ]),
  ]);
  const now = Date.now();
  const validity = derSequence([
    derUtcTime(new Date(now - 60 * 60 * 1000)),
    derUtcTime(new Date(now + 24 * 60 * 60 * 1000)),
  ]);
  const basicConstraintsValue = derSequence([
    Buffer.from([0x01, 0x01, 0xff]), // CA:TRUE
  ]);
  const sanValue = derSequence([
    derTag(0x82, Buffer.from('localhost', 'ascii')),
    derTag(0x87, Buffer.from([127, 0, 0, 1])), // IP:127.0.0.1
  ]);
  const extensions = derTag(
    0xa3,
    derSequence([
      derSequence([
        derOid('2.5.29.19'),
        Buffer.from([0x01, 0x01, 0xff]), // critical = TRUE
        derTag(0x04, basicConstraintsValue),
      ]),
      derSequence([derOid('2.5.29.17'), derTag(0x04, sanValue)]),
    ]),
  );
  const tbs = derSequence([
    derTag(0xa0, derInteger([0x02])), // v3
    derInteger([0x01]),
    sha256WithRsaAlg,
    cnName,
    validity,
    cnName,
    spkiDer,
    extensions,
  ]);
  const signature = sign('sha256', tbs, privateKey);
  const certDer = derSequence([tbs, sha256WithRsaAlg, derBitString(signature)]);
  const b64 = certDer
    .toString('base64')
    .match(/.{1,64}/g)
    .join('\n');
  const cert = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return { key, cert };
}

function startApi(dir) {
  const { key, cert } = createEphemeralLoopbackTlsMaterial();
  const caPath = join(dir, 'ca.pem');
  writeFileSync(caPath, cert);
  const state = {
    comments: [],
    posts: [],
    patches: [],
    writes: [],
    prState: 'open',
    runStatus: 'completed',
    nextId: 900,
  };
  const server = createServer({ key, cert }, (req, res) => {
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
        const found = state.comments.find((c) => String(c.id) === commentId[1]);
        if (found) found.body = body.body;
        return send(200, { id: Number(commentId[1]) });
      }
      if (commentId) {
        const found = state.comments.find((c) => String(c.id) === commentId[1]);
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
  });
  server.listen(0, '127.0.0.1');
  return { server, state, caPath };
}

const ghEnv = (caPath, port, extra = {}) => {
  const env = { ...process.env };
  // The host session may carry proxy variables; the local API must be direct.
  for (const k of [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'SSL_CERT_FILE',
  ])
    delete env[k];
  return {
    ...env,
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    GH_HOST: `127.0.0.1:${port}`,
    GH_TOKEN: 'rig-token',
    GH_ENTERPRISE_TOKEN: 'rig-token',
    ...(caPath ? { SSL_CERT_FILE: caPath } : {}),
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    ...extra,
  };
};

async function probeGhTlsTrust(caPath, port) {
  const res = await run('gh', ['api', 'user', '--jq', '.login'], {
    env: ghEnv(caPath, port),
  });
  return {
    trusted: res.status === 0 && res.stdout.trim() === 'qwen-code-ci-bot',
    status: res.status,
    stderr: res.stderr,
  };
}

function seedArtifacts(dir, row) {
  const art = join(dir, 'work', 'verify-results', 'prA-verify-1');
  mkdirSync(art, { recursive: true });
  const [, , env] = row;
  rmSync(join(art, 'verdict.txt'), { force: true });
  if (env.AGENT_VERDICT)
    writeFileSync(join(art, 'verdict.txt'), `${env.AGENT_VERDICT}\n`);
  writeFileSync(join(art, 'assertions.json'), env.ASSERTIONS_JSON || ALL_GREEN);
  rmSync(join(art, 'report.md'), { force: true });
  if (!env.NO_REPORT) writeFileSync(join(art, 'report.md'), DEFAULT_REPORT);
  writeFileSync(
    join(dir, 'work', 'verify-results', 'prepare.log'),
    'npm ERR boom\n',
  );
}

async function assertExistingParsersOnLegacyComment(
  dir,
  comment,
  expected,
  parsers,
) {
  const sepIdx = comment.body.indexOf('\n\n');
  expect(sepIdx, `comment ${comment.id} header separator`).toBeGreaterThan(0);
  const headerLines = comment.body.slice(0, sepIdx).split('\n');
  for (const line of headerLines) {
    expect(line, `comment ${comment.id} header line`).toMatch(
      HEADER_COMMENT_RE,
    );
    expect(line).not.toContain('verify-verdict=');
  }
  const runInHeader = comment.body.match(
    /^<!-- qwen-triage:verify-run=(\d+) -->$/m,
  )?.[1];
  expect(runInHeader, `comment ${comment.id} verify-run`).toBe(expected.runId);
  const runMarker = `<!-- qwen-triage:verify-run=${expected.runId} -->`;

  const pf = join(dir, `legacy-payload-${comment.id}.json`);
  writeFileSync(pf, JSON.stringify([comment]));

  // 1. Resolve PR OWN_META_JQ: selects running receipt id and/or substantive id.
  const r1 = await jqFile(
    parsers.ownMetaJq,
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
      runMarker,
      '--arg',
      'sub',
      '<!-- qwen-triage:verify-substantive -->',
      '--arg',
      'bot',
      comment.user.login,
    ],
    pf,
  );
  expect(r1.status, r1.stderr).toBe(0);
  const expectedOwn = expected.running ? String(comment.id) : '';
  const expectedSub = expected.substantive ? String(comment.id) : '';
  expect(r1.stdout.replace(/\n$/, ''), `OWN_META_JQ #${comment.id}`).toBe(
    `${expectedOwn}\t${expectedSub}`,
  );

  // 2. publish-verify ownership lookup: selects id, sub, flaky, running.
  const rPub = await jqFile(
    parsers.pubOwnJq,
    [
      '-sr',
      '--arg',
      'bot',
      comment.user.login,
      '--arg',
      'run',
      runMarker,
      '--arg',
      'sub',
      '<!-- qwen-triage:verify-substantive -->',
      '--arg',
      'flaky',
      FLAKY_MARK,
      '--arg',
      'running',
      '<!-- qwen-triage:verify-state=running -->',
    ],
    pf,
  );
  expect(rPub.status, rPub.stderr).toBe(0);
  expect(rPub.stdout.trim(), `publish OWN_META #${comment.id}`).toBe(
    `${comment.id}\t${expected.substantive}\t${expected.flaky}\t${expected.running}`,
  );

  // 3. Deepen step verify-head sed parser: exact 40-hex OID when present, '' otherwise.
  const prev = join(dir, `legacy-prev-${comment.id}.md`);
  writeFileSync(prev, comment.body);
  const sedCmd = parsers.sedMatch.replace(
    '"$RUNNER_TEMP/verify-context/previous-report.md"',
    JSON.stringify(prev),
  );
  const r2 = await run('bash', ['-euo', 'pipefail', '-c', sedCmd]);
  expect(r2.status, r2.stderr).toBe(0);
  expect(r2.stdout.trim(), `deepen verify-head #${comment.id}`).toBe(
    expected.head,
  );

  // 4. cancel-on-close Source 2 filter: selects runId iff running receipt.
  const rS2 = await jqFile(
    parsers.source2Jq,
    ['-sr', '--arg', 'bot', comment.user.login],
    pf,
  );
  expect(rS2.status, rS2.stderr).toBe(0);
  expect(rS2.stdout.trim(), `cancel Source 2 #${comment.id}`).toBe(
    expected.running ? expected.runId : '',
  );
}

describe('verify-verdict real gh terminal gate', () => {
  let sharedDir;
  let sharedServer;
  let sharedState;
  let sharedCaPath;
  let sharedPort;
  let ghTlsProbe = { trusted: false, status: -1, stderr: 'not probed' };

  const parsers = {
    ownMetaJq: resolvePrRun.match(/OWN_META_JQ='([\s\S]*?)'/)?.[1],
    pubOwnJq: publishRun.match(
      /jq -sr --arg bot "\$BOT_LOGIN" --arg run "\$RUN_MARKER" --arg sub "\$SUBSTANTIVE_MARKER" --arg flaky "\$FLAKY_MARKER" --arg running "\$STATUS_MARKER"\s*\\\s*'([\s\S]*?)'/,
    )?.[1],
    sedMatch: deepenRun.match(
      /prev="\$\((sed -n '1,\/\^\$\/p'[\s\S]*?sed -n 1p)\)"/,
    )?.[1],
    source2Jq: sweepRun.match(
      /jq -sr --arg bot "\$VERIFY_BOT_LOGIN"\s*\\\s*'([\s\S]*?)'/,
    )?.[1],
  };

  beforeAll(async () => {
    sharedDir = mkdtempSync(join(tmpdir(), 'verify-verdict-real-gh-'));
    writeReviewStateStub(sharedDir);
    const started = startApi(sharedDir);
    sharedServer = started.server;
    sharedState = started.state;
    sharedCaPath = started.caPath;
    await new Promise((resolve, reject) => {
      sharedServer.once('error', reject);
      sharedServer.once('listening', () => {
        sharedServer.off('error', reject);
        resolve();
      });
    });
    sharedPort = sharedServer.address().port;
    ghTlsProbe = await probeGhTlsTrust(sharedCaPath, sharedPort);
  }, 60000);

  afterAll(() => {
    sharedServer?.close();
    if (sharedDir) rmSync(sharedDir, { recursive: true, force: true });
  });

  it('drives the unmodified publisher and finalizer through real gh over TLS', async (ctx) => {
    if (!ghTlsProbe.trusted) {
      // Capability probe failed (e.g. macOS Go gh ignoring SSL_CERT_FILE or
      // gh absent) — skip cleanly instead of failing non-Linux scripts shards.
      ctx.skip();
    }

    // Negative control: without SSL_CERT_FILE the real gh client must reject
    // our self-signed CA (the same x509 refusal darwin hits), proving the
    // probe above is load-bearing rather than an unverified TLS bypass.
    const untrusted = await probeGhTlsTrust(null, sharedPort);
    expect(untrusted.trusted).toBe(false);
    expect(untrusted.stderr).toMatch(/x509|certificate|authority/i);

    sharedState.prState = 'open';
    sharedState.comments.length = 0;
    sharedState.posts.length = 0;
    sharedState.patches.length = 0;
    sharedState.writes.length = 0;

    const summary = join(sharedDir, 'summary.md');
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
      const runId = String(100 + seen.size);
      seen.add(verdict);
      seedArtifacts(sharedDir, row);
      const beforeWrites = sharedState.writes.length;
      const res = await run('bash', ['-c', publishScript()], {
        cwd: join(sharedDir, 'work'),
        env: ghEnv(sharedCaPath, sharedPort, {
          RUNNER_TEMP: sharedDir,
          GITHUB_REPOSITORY: 'QwenLM/qwen-code',
          GITHUB_STEP_SUMMARY: summary,
          GITHUB_RUN_ID: runId,
          GITHUB_RUN_ATTEMPT: '1',
          PR_NUMBER: '7999',
          RUN_URL: `https://github.com/QwenLM/qwen-code/actions/runs/${runId}`,
          VERIFY_RESULT: 'success',
          DOWNLOAD_OUTCOME: 'success',
          VERDICT: 'pass',
          FLAKE_VERDICT: 'pass',
          SKIP_REASON: '',
          PREPARE_FAILURE_PHASE: '',
          VERIFY_HEAD_OID: 'a'.repeat(40),
          VERIFY_REVIEW_SHA256: REVIEW_STUB_SHA,
          VERIFY_PR_REVIEW_STATE: join(sharedDir, 'review-state-stub.mjs'),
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
      expect(sharedState.writes.length, `${verdict} write count`).toBe(
        beforeWrites + 1,
      );
      const posted = sharedState.writes[sharedState.writes.length - 1];
      expect(posted, verdict).toBeTruthy();
      const lines = assertVerdictHeader(posted.body, verdict, row[4]);
      expect(lines).toContain(`<!-- qwen-triage:verify-run=${runId} -->`);
      expect(lines[lines.length - 1]).toBe(verdictMarker(verdict));
    }
    expect(seen.size).toBe(12);

    // Running-receipt adoption via real gh PATCH: seed an in-flight running
    // receipt for run 200 and confirm publish-verify replaces it in place with
    // a terminal verify-verdict header (no verify-state=running left behind).
    sharedState.comments.length = 0;
    sharedState.posts.length = 0;
    sharedState.patches.length = 0;
    sharedState.writes.length = 0;
    sharedState.comments.push({
      id: 201,
      user: { login: 'qwen-code-ci-bot' },
      body: '<!-- qwen-triage:verify -->\n<!-- qwen-triage:verify-state=running -->\n<!-- qwen-triage:verify-run=200 -->\n\nrunning',
    });
    const mergeReadyRow = TERMINAL_BRANCH_CASES.find(
      ([, , , v]) => v === 'passed:merge_ready',
    );
    seedArtifacts(sharedDir, mergeReadyRow);
    const adoptRes = await run('bash', ['-c', publishScript()], {
      cwd: join(sharedDir, 'work'),
      env: ghEnv(sharedCaPath, sharedPort, {
        RUNNER_TEMP: sharedDir,
        GITHUB_REPOSITORY: 'QwenLM/qwen-code',
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_RUN_ID: '200',
        GITHUB_RUN_ATTEMPT: '1',
        PR_NUMBER: '7999',
        RUN_URL: 'https://github.com/QwenLM/qwen-code/actions/runs/200',
        VERIFY_RESULT: 'success',
        DOWNLOAD_OUTCOME: 'success',
        VERDICT: 'pass',
        FLAKE_VERDICT: 'pass',
        SKIP_REASON: '',
        PREPARE_FAILURE_PHASE: '',
        VERIFY_HEAD_OID: 'a'.repeat(40),
        VERIFY_REVIEW_SHA256: REVIEW_STUB_SHA,
        VERIFY_PR_REVIEW_STATE: join(sharedDir, 'review-state-stub.mjs'),
        VERIFY_PR_CHECK: join(process.cwd(), 'scripts', 'verify-pr-check.mjs'),
        VERIFY_REPORT_SANITIZER: join(
          process.cwd(),
          'scripts',
          'verify-pr-sanitize-report.mjs',
        ),
        ...mergeReadyRow[2],
      }),
    });
    expect(adoptRes.status, adoptRes.stderr).toBe(0);
    expect(sharedState.patches).toHaveLength(1);
    expect(sharedState.patches[0].id).toBe('201');
    const adoptedHeader = assertVerdictHeader(
      sharedState.patches[0].body,
      'passed:merge_ready',
      mergeReadyRow[4],
    );
    expect(adoptedHeader).toEqual([
      '<!-- qwen-triage:verify -->',
      '<!-- qwen-triage:verify-run=200 -->',
      `<!-- qwen-triage:verify-head=${'a'.repeat(40)} -->`,
      '<!-- qwen-triage:verify-substantive -->',
      verdictMarker('passed:merge_ready'),
    ]);

    // Close-time finalizer: seed a live running receipt, close the PR, and
    // let the real step replace it through real gh PATCH.
    sharedState.prState = 'closed';
    sharedState.comments.length = 0;
    sharedState.posts.length = 0;
    sharedState.patches.length = 0;
    sharedState.writes.length = 0;
    sharedState.comments.push({
      id: 101,
      user: { login: 'qwen-code-review-bot' },
      body: '<!-- qwen-triage:verify -->\n<!-- qwen-triage:verify-state=running -->\n<!-- qwen-triage:verify-run=42 -->\n\nrunning',
    });
    const ids = join(sharedDir, 'ids.txt');
    writeFileSync(ids, '42\n');
    const fin = await run('bash', ['-c', finalizeRun], {
      cwd: sharedDir,
      env: ghEnv(sharedCaPath, sharedPort, {
        GITHUB_REPOSITORY: 'QwenLM/qwen-code',
        GITHUB_STEP_SUMMARY: summary,
        PR_NUMBER: '7999',
        VERIFY_BOT_LOGIN: 'qwen-code-review-bot',
        FINALIZE_IDS: ids,
        RUN_URL_BASE: 'https://github.com/QwenLM/qwen-code/actions/runs',
      }),
    });
    expect(fin.status, fin.stderr).toBe(0);
    expect(sharedState.patches).toHaveLength(1);
    const finalized = sharedState.patches[0].body;
    expect(finalized.split('\n\n')[0].split('\n')).toEqual([
      '<!-- qwen-triage:verify -->',
      '<!-- qwen-triage:verify-run=42 -->',
      verdictMarker('incomplete:cancelled'),
    ]);
    expect(parsers.source2Jq).toBeTruthy();
    const payloadFile = join(sharedDir, 'comments.json');
    writeFileSync(payloadFile, JSON.stringify(sharedState.comments));
    const s2 = await jqFile(
      parsers.source2Jq,
      ['-sr', '--arg', 'bot', 'qwen-code-review-bot'],
      payloadFile,
    );
    expect(s2.status, s2.stderr).toBe(0);
    expect(s2.stdout.trim()).toBe('');
  }, 180000);

  it('parses checked-in legacy published verify comments across every existing header parser', async () => {
    // Runs offline in every CI lane (no GH_TOKEN or egress required); missing
    // fixture fails closed rather than skipping.
    const fixtureData = JSON.parse(readFileSync(LEGACY_FIXTURE_PATH, 'utf8'));
    const comments = fixtureData.comments;
    expect(comments.length).toBeGreaterThanOrEqual(8);
    const recorded = comments.filter((c) => c.source === 'recorded-pr-18614');
    expect(recorded.length).toBeGreaterThanOrEqual(6);
    expect(recorded.some((c) => c.expectedHead.length === 40)).toBe(true);
    expect(recorded.some((c) => c.expectedSubstantive)).toBe(true);
    expect(comments.some((c) => c.expectedFlaky)).toBe(true);
    expect(comments.some((c) => c.expectedRunning)).toBe(true);

    expect(parsers.ownMetaJq).toBeTruthy();
    expect(parsers.pubOwnJq).toBeTruthy();
    expect(parsers.sedMatch).toBeTruthy();
    expect(parsers.source2Jq).toBeTruthy();

    const scratch = mkdtempSync(join(tmpdir(), 'verify-legacy-corpus-'));
    try {
      for (const c of comments) {
        await assertExistingParsersOnLegacyComment(
          scratch,
          { id: c.id, user: c.user, body: c.body },
          {
            runId: c.expectedRunId,
            head: c.expectedHead,
            substantive: c.expectedSubstantive,
            flaky: c.expectedFlaky,
            running: c.expectedRunning,
          },
          parsers,
        );
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 90000);

  it.skipIf(process.env.QWEN_VERIFY_REFRESH_LIVE_CORPUS !== '1')(
    're-checks live published verify comments on opt-in refresh',
    async () => {
      const res = await run('gh', [
        'api',
        'repos/QwenLM/qwen-code/issues/18614/comments?per_page=100',
        '--jq',
        '[.[] | select((.body // "") | startswith("<!-- qwen-triage:verify -->")) | {id, user, body}]',
      ]);
      expect(res.status, res.stderr).toBe(0);
      const live = JSON.parse(res.stdout);
      expect(live.length).toBeGreaterThan(0);
      const scratch = mkdtempSync(join(tmpdir(), 'verify-live-corpus-'));
      try {
        for (const c of live) {
          const normalized = c.body.replace(/\r\n/g, '\n');
          const hdr = normalized.slice(0, normalized.indexOf('\n\n'));
          const hdrLines = hdr.split('\n');
          const runId = hdr.match(
            /^<!-- qwen-triage:verify-run=(\d+) -->$/m,
          )?.[1];
          expect(runId, `live comment ${c.id} runId`).toBeTruthy();
          const head =
            hdr.match(
              /^<!-- qwen-triage:verify-head=([0-9a-f]{40}) -->$/m,
            )?.[1] ?? '';
          await assertExistingParsersOnLegacyComment(
            scratch,
            { id: c.id, user: c.user, body: normalized },
            {
              runId,
              head,
              substantive: hdrLines.includes(
                '<!-- qwen-triage:verify-substantive -->',
              ),
              flaky: hdrLines.includes(FLAKY_MARK),
              running: hdrLines.includes(
                '<!-- qwen-triage:verify-state=running -->',
              ),
            },
            parsers,
          );
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    90000,
  );
});
