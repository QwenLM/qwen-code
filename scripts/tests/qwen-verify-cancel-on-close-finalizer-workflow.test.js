/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const workflowPath = '.github/workflows/qwen-verify-cancel-on-close.yml';
const rawWorkflow = readFileSync(workflowPath, 'utf8');
const doc = parse(rawWorkflow);

describe('qwen-verify-cancel-on-close finalizer', () => {
  const withFinalizer = (fn) => {
    const script = doc.jobs['cancel-verify'].steps[1].run;
    const dir = mkdtempSync(join(tmpdir(), 'verify-finalize-'));
    try {
      const ids = join(dir, 'ids.txt');
      const patchLog = join(dir, 'patch.jsonl');
      const comments = join(dir, 'comments.json');
      const patchBlip = join(dir, 'patch-blip.log');
      const prStateCalls = join(dir, 'pr-state-calls.log');
      const listCalls = join(dir, 'list-calls.log');
      const reReadCalls = join(dir, 're-read-calls.log');
      const runStateReads = join(dir, 'run-state-reads.log');
      const sleepLog = join(dir, 'sleep.log');
      writeFileSync(
        join(dir, 'sleep'),
        '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$SLEEP_LOG"\nexit 0\n',
        { mode: 0o755 },
      );
      const M = '<!-- qwen-triage:verify -->';
      const R = (n) => `<!-- qwen-triage:verify-run=${n} -->`;
      const S = '<!-- qwen-triage:verify-state=running -->';
      const receipt = (id, run, extra = '') =>
        `${M}\n${S}\n${R(run)}\n\n🔬 running${extra}`;
      // Decoys share a cancelled run ID so author, header and state checks matter.
      const fixture = [
        {
          id: 1,
          user: { login: 'qwen-code-review-bot' },
          body: receipt(1, 3001),
        },
        // Same run id, WRONG AUTHOR — the author clause must reject it.
        { id: 2, user: { login: 'random-user' }, body: receipt(2, 3001) },
        // Same run id, markers only AFTER the blank line — scope must reject.
        {
          id: 3,
          user: { login: 'qwen-code-review-bot' },
          body: `${M}\n${R(3001)}\n\nquoted below\n${S}`,
        },
        // Same run id, already finalized — running clause must reject.
        {
          id: 4,
          user: { login: 'qwen-code-review-bot' },
          body: `${M}\n${R(3001)}\n\nfinal report`,
        },
        // A second recorded run with its own receipt.
        {
          id: 5,
          user: { login: 'qwen-code-review-bot' },
          body: receipt(5, 3002),
        },
        // R2-6: a re-run leaves a STALE running receipt for the same run id
        // listed after the current one. The finalize step rewrites EVERY
        // matching bot-owned duplicate (ids 1 and 7), so no duplicate is
        // left advertising a running round on a closed PR.
        {
          id: 7,
          user: { login: 'qwen-code-review-bot' },
          body: receipt(7, 3001),
        },
        // Null body must not blow up the whole jq program.
        { id: 6, user: { login: 'qwen-code-review-bot' }, body: null },
        // A run whose receipt was ALREADY replaced by a terminal report.
        {
          id: 8,
          user: { login: 'qwen-code-review-bot' },
          body: `${M}\n${R(3003)}\n\n## real published report`,
        },
      ];
      writeFileSync(
        join(dir, 'gh'),
        `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const all = args.join(' ');
if (all.includes('/comments') && all.includes('PATCH')) {
  const id = all.split('issues/comments/')[1].split(' ')[0];
  const b = args.find((a) => a.startsWith('body=@'));
  const body = b ? fs.readFileSync(b.slice(6), 'utf8') : '';
  fs.appendFileSync(process.env.PATCH_LOG, JSON.stringify({ id, body }) + '\\n');
  if (process.env.STUB_PATCH_FAIL) process.exit(1);
  if (process.env.STUB_PATCH_RATE_LIMIT_ONCE) {
    const attempts = fs.readFileSync(process.env.PATCH_LOG, 'utf8').trim().split('\\n').filter(Boolean).length;
    if (attempts === 1) {
      console.error('gh: secondary rate limit (HTTP 403)');
      process.exit(1);
    }
  }
  if (process.env.STUB_PATCH_BLIP) {
    fs.appendFileSync(process.env.PATCH_BLIP, 'x\\n');
    if (fs.readFileSync(process.env.PATCH_BLIP, 'utf8').trim().split('\\n').length === 1) process.exit(1);
  }
  console.log('{}');
  process.exit(0);
}
if (all.includes('/actions/runs/') && all.includes('--jq .status')) {
  const rid = all.split('actions/runs/')[1].split(' ')[0];
  fs.appendFileSync(process.env.RUN_STATE_READS, rid + '\\n');
  if (process.env.STUB_FINAL_RUN_STATE === 'fail') process.exit(1);
  if (process.env.STUB_FINAL_RUN_STATE === 'fail_once') {
    const n = fs.readFileSync(process.env.RUN_STATE_READS, 'utf8').trim().split('\\n').length;
    if (n === 1) process.exit(1);
    console.log('completed');
    process.exit(0);
  }
  if (process.env.STUB_FINAL_RUN_STATE === 'completed_then_live') {
    const n = fs.readFileSync(process.env.RUN_STATE_READS, 'utf8').trim().split('\\n').length;
    console.log(n === 1 ? 'completed' : 'in_progress');
    process.exit(0);
  }
  console.log(process.env.STUB_FINAL_RUN_STATE || 'completed');
  process.exit(0);
}
if (all.includes('pulls/') && !all.includes('/comments')) {
  fs.appendFileSync(process.env.PR_STATE_CALLS, 'x\\n');
  if (process.env.STUB_FINAL_PR_STATE === 'fail_once') {
    const n = fs.readFileSync(process.env.PR_STATE_CALLS, 'utf8').trim().split('\\n').length;
    if (n === 1) process.exit(1);
    console.log('closed');
    process.exit(0);
  }
  if (process.env.STUB_FINAL_PR_STATE === 'closed_then_blip') {
    const n = fs.readFileSync(process.env.PR_STATE_CALLS, 'utf8').trim().split('\\n').length;
    if (n === 2) process.exit(1);
    console.log('closed');
    process.exit(0);
  }
  if (process.env.STUB_FINAL_PR_STATE === 'closed_then_fail_first_receipt') {
    const n = fs.readFileSync(process.env.PR_STATE_CALLS, 'utf8').trim().split('\\n').length;
    if (n >= 2 && n <= 4) process.exit(1);
    console.log('closed');
    process.exit(0);
  }
  if (process.env.STUB_FINAL_PR_STATE === 'closed_then_open') {
    const n = fs.readFileSync(process.env.PR_STATE_CALLS, 'utf8').trim().split('\\n').length;
    console.log(n === 1 ? 'closed' : 'open');
    process.exit(0);
  }
  if (process.env.STUB_FINAL_PR_STATE === 'closed_then_open_late') {
    const n = fs.readFileSync(process.env.PR_STATE_CALLS, 'utf8').trim().split('\\n').length;
    console.log(n <= 2 ? 'closed' : 'open');
    process.exit(0);
  }
  if (process.env.STUB_FINAL_PR_STATE === 'closed_then_garbage') {
    const n = fs.readFileSync(process.env.PR_STATE_CALLS, 'utf8').trim().split('\\n').length;
    console.log(n === 2 ? '<html>proxy</html>' : 'closed');
    process.exit(0);
  }
  if (process.env.STUB_FINAL_PR_STATE === 'fail') {
    console.log('{"message":"Bad Gateway"}');
    console.error('gh: Bad Gateway (HTTP 502)');
    process.exit(1);
  }
  if (process.env.STUB_FINAL_PR_STATE) {
    console.log(process.env.STUB_FINAL_PR_STATE);
    process.exit(0);
  }
  console.log('closed');
  process.exit(0);
}
if (all.includes('/comments/') && !all.includes('PATCH')) {
  const cid = all.split('issues/comments/')[1].split(' ')[0];
  fs.appendFileSync(process.env.REREAD_CALLS, cid + '\\n');
  // Single-comment re-read: the publisher may have finalized it already.
  if (process.env.STUB_REREAD_FAIL) {
    console.log('{"message":"Bad Gateway"}');
    console.error('gh: Bad Gateway (HTTP 502)');
    process.exit(1);
  }
  if (process.env.STUB_REREAD_BLIP) {
    const n = fs.readFileSync(process.env.REREAD_CALLS, 'utf8').trim().split('\\n').length;
    if (n === 1) process.exit(1);
  }
  if (process.env.STUB_LIVE_FINALIZED) {
    console.log('<!-- qwen-triage:verify -->\\n\\n## real report');
    process.exit(0);
  }
  if (process.env.STUB_LIVE_INLINE_QUOTE) {
    console.log('<!-- qwen-triage:verify -->\\n<!-- qwen-triage:verify-run=3001 -->\\nquoted <!-- qwen-triage:verify-state=running --> inline\\n\\n## real report');
    process.exit(0);
  }
  if (process.env.STUB_LIVE_BODY_QUOTED) {
    console.log('<!-- qwen-triage:verify -->\\n<!-- qwen-triage:verify-run=3001 -->\\n\\nQuoted below:\\n<!-- qwen-triage:verify-state=running -->');
    process.exit(0);
  }
  const arr = JSON.parse(fs.readFileSync(process.env.COMMENTS_JSON, 'utf8'));
  const hit = arr.find((c) => String(c.id) === cid);
  const body = hit ? hit.body : '';
  console.log(process.env.STUB_CRLF ? body.replace(/\\n/g, '\\r\\n') : body);
  process.exit(0);
}
if (all.includes('/comments')) {
  fs.appendFileSync(process.env.LIST_CALLS, 'x\\n');
  if (process.env.STUB_LIST_FAIL) {
    console.log('{"message":"Service Unavailable"}');
    console.error('gh: Service Unavailable (HTTP 503)');
    process.exit(1);
  }
  if (process.env.STUB_LIST_BLIP) {
    if (fs.readFileSync(process.env.LIST_CALLS, 'utf8').trim().split('\\n').length === 1) process.exit(1);
  }
  const arr = JSON.parse(fs.readFileSync(process.env.COMMENTS_JSON, 'utf8'));
  const norm = process.env.STUB_CRLF
    ? arr.map((c) => (c.body ? { ...c, body: c.body.replace(/\\n/g, '\\r\\n') } : c))
    : arr;
  if (process.env.STUB_MULTIPAGE_COMMENTS) {
    const mid = Math.ceil(norm.length / 2);
    console.log(JSON.stringify(norm.slice(0, mid)) + '\\n' + JSON.stringify(norm.slice(mid)));
    process.exit(0);
  }
  console.log(JSON.stringify(norm));
  process.exit(0);
}
process.exit(0);
`,
        { mode: 0o755 },
      );
      const summary = join(dir, 'summary.md');
      const run = (runIds, extraEnv = {}, expectedStatus = 0) => {
        writeFileSync(patchLog, '');
        writeFileSync(summary, '');
        if (runIds === null) {
          rmSync(ids, { force: true });
        } else {
          writeFileSync(ids, runIds.map((id) => `${id}\n`).join(''));
        }
        writeFileSync(comments, JSON.stringify(fixture));
        writeFileSync(patchBlip, '');
        writeFileSync(prStateCalls, '');
        writeFileSync(listCalls, '');
        writeFileSync(reReadCalls, '');
        writeFileSync(runStateReads, '');
        writeFileSync(sleepLog, '');
        const res = spawnSync('bash', ['-c', script], {
          cwd: dir,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            GH_TOKEN: 'x',
            GITHUB_REPOSITORY: 'QwenLM/qwen-code',
            GITHUB_STEP_SUMMARY: summary,
            PR_NUMBER: '42',
            VERIFY_BOT_LOGIN: 'qwen-code-review-bot',
            FINALIZE_IDS: ids,
            PATCH_LOG: patchLog,
            COMMENTS_JSON: comments,
            PATCH_BLIP: patchBlip,
            PR_STATE_CALLS: prStateCalls,
            LIST_CALLS: listCalls,
            REREAD_CALLS: reReadCalls,
            RUN_STATE_READS: runStateReads,
            SLEEP_LOG: sleepLog,
            RUN_URL_BASE: 'https://github.com/QwenLM/qwen-code/actions/runs',
            ...extraEnv,
          },
        });
        expect(res.status, res.stderr).toBe(expectedStatus);
        return {
          patches: readFileSync(patchLog, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l)),
          summary: readFileSync(summary, 'utf8'),
          stdout: res.stdout,
          stderr: res.stderr,
          prStateCalls: readFileSync(prStateCalls, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean).length,
          listCalls: readFileSync(listCalls, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean).length,
          reReadCalls: readFileSync(reReadCalls, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean),
          runStateReads: readFileSync(runStateReads, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean),
          sleepArgs: readFileSync(sleepLog, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean),
        };
      };

      fn(run);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('finalizes only the bot-owned running receipt for each recorded run', () => {
    withFinalizer((run) => {
      const ok = run(['3001', '3002']);
      // R3-7: BOTH bot-owned running receipts for run 3001 are finalized —
      // the producer's adoption race can leave an older duplicate, and it
      // must not keep advertising a running round on a closed PR.
      expect(ok.patches.map((p) => p.id)).toEqual(['1', '7', '5']);
      // R1-5: the replacement keeps the run link and the Chinese block, and
      // R1-4: it must DROP the running marker and KEEP the run marker.
      const body = ok.patches[0].body;
      expect(body).not.toContain('verify-state=running');
      expect(body.split('\n\n')[0].split('\n')).toEqual([
        '<!-- qwen-triage:verify -->',
        '<!-- qwen-triage:verify-run=3001 -->',
        '<!-- qwen-triage:verify-verdict=incomplete:cancelled -->',
      ]);
      expect(body).toContain('<!-- qwen-triage:verify-run=3001 -->');
      // R1-3: the finalized receipt must also be invisible to the sweep's
      // Source 2 filter — the third parser of the same header grammar.
      const source2Jq = doc.jobs['cancel-verify'].steps[0].run.match(
        /jq -sr --arg bot "\$VERIFY_BOT_LOGIN"\s*\\\s*'([\s\S]*?)'/,
      )?.[1];
      expect(source2Jq).toBeTruthy();
      const source2Res = spawnSync(
        'jq',
        ['-sr', '--arg', 'bot', 'qwen-code-review-bot', source2Jq],
        {
          input: JSON.stringify([
            { id: 1, user: { login: 'qwen-code-review-bot' }, body },
          ]),
          encoding: 'utf8',
        },
      );
      expect(source2Res.status, source2Res.stderr).toBe(0);
      expect(source2Res.stdout.trim()).toBe('');
      expect(body).toContain(
        '[workflow run](https://github.com/QwenLM/qwen-code/actions/runs/3001)',
      );
      expect(body).toContain('<summary>中文');
      // R4-1: never assert an unobserved outcome. The publisher may already
      // have posted the real report, so this must not claim there is none.
      expect(body).not.toContain('will not produce a report');
      expect(body).not.toContain('不会再产出报告');
      expect(body).toContain('outcome and per-round logs');
      expect(body).toContain('PR 已关闭，本轮已不再运行');
      // R1-5: the family's attribution footer.
      expect(
        body.trimEnd().endsWith('— _Qwen Code · sandboxed verification_'),
      ).toBe(true);
      expect(ok.summary).toContain('Finalized 3 running receipt(s)');
      expect(ok.runStateReads).toEqual(['3001', '3001', '3002']);

      // A completed read in the sweep is not a perpetual licence to PATCH:
      // an attempt-2 re-run reuses this run id and its running receipt.
      const restarted = run(
        ['3001'],
        {
          STUB_FINAL_RUN_STATE: 'in_progress',
        },
        1,
      );
      expect(restarted.patches).toEqual([]);
      expect(restarted.runStateReads).toEqual(['3001', '3001']);
      expect(restarted.summary).toContain(
        'not completed; receipt 1 was not finalized',
      );
      const restartedMidSweep = run(
        ['3001'],
        {
          STUB_FINAL_RUN_STATE: 'completed_then_live',
        },
        1,
      );
      expect(restartedMidSweep.patches.map((p) => p.id)).toEqual(['1']);
      expect(restartedMidSweep.summary).toContain(
        'not completed; receipt 7 was not finalized',
      );
      const runStateUnknown = run(
        ['3001'],
        { STUB_FINAL_RUN_STATE: 'fail' },
        1,
      );
      expect(runStateUnknown.patches).toEqual([]);
      expect(runStateUnknown.runStateReads).toEqual([
        '3001',
        '3001',
        '3001',
        '3001',
        '3001',
        '3001',
      ]);
    });
  });

  it('avoids writes without recorded runs, credentials or a readable listing', () => {
    withFinalizer((run) => {
      // No recorded runs, no bot login, or an unreadable listing: no writes.
      const noRecorded = run([]);
      expect(noRecorded.patches).toEqual([]);
      expect(noRecorded.prStateCalls).toBe(0);
      expect(noRecorded.listCalls).toBe(0);
      // R2-7: if the sweep exits before creating FINALIZE_IDS (or Step 1 did
      // not run), the file does not exist at all. `[ -s ]` must exit 0 cleanly
      // for both a missing file and an empty file.
      const absentFile = run(null);
      expect(absentFile.patches).toEqual([]);
      expect(absentFile.listCalls).toBe(0);
      const noBotLogin = run(['3001'], { VERIFY_BOT_LOGIN: '' }, 1);
      expect(noBotLogin.patches).toEqual([]);
      expect(noBotLogin.prStateCalls).toBe(0);
      expect(noBotLogin.listCalls).toBe(0);
      const listFail = run(['3001'], { STUB_LIST_FAIL: '1' }, 1);
      expect(listFail.patches).toEqual([]);
      expect(listFail.listCalls).toBe(3);
      expect(listFail.sleepArgs).toEqual(['2', '2']);
      expect(listFail.stderr).toContain('HTTP 503');
      const missingToken = run(['3001'], { GH_TOKEN: '' }, 1);
      expect(missingToken.patches).toEqual([]);
      expect(missingToken.prStateCalls).toBe(0);
      expect(missingToken.summary).toContain('requires CI_BOT_PAT');
      expect(listFail.stdout).toContain(
        '::warning::Could not list comments to finalize running receipts.',
      );
      // R2-5: one transient PATCH failure must not lose the receipt on a
      // one-shot closed event.
      const patchBlipArm = run(['3001'], { STUB_PATCH_BLIP: '1' });
      expect(patchBlipArm.patches.map((p) => p.id)).toEqual(['1', '1', '7']);
      expect(patchBlipArm.summary).toContain('Finalized 2 running receipt(s)');
      expect(patchBlipArm.stdout).not.toContain('Could not finalize');
    });
  });

  it('matches only live running receipts across pages and re-reads', () => {
    withFinalizer((run) => {
      // R3-9 + Verify-PR F3: a recorded run with NO matching running receipt
      // emits an aggregate notice with accurate cause-neutral wording (covers
      // both never-started rounds and rounds already finalized by the publisher).
      const noMatch = run(['9999']);
      expect(noMatch.patches).toEqual([]);
      expect(noMatch.stdout).not.toContain('::warning::');
      expect(noMatch.stdout).toContain(
        '::notice::No running receipt found for 1 of 1 recorded run(s)',
      );
      expect(noMatch.stdout).toContain('already finalized by the publisher');
      expect(noMatch.summary).toContain(
        'normal when a round never started or was already finalized',
      );
      const alreadyPublishedOnly = run(['3003']);
      expect(alreadyPublishedOnly.patches).toEqual([]);
      expect(alreadyPublishedOnly.stdout).not.toContain(
        'rounds that never reached Resolve PR legitimately have none',
      );
      expect(alreadyPublishedOnly.stdout).toContain(
        'already finalized by the publisher',
      );

      // Multi-page comment listing (`[page1]\n[page2]`) and CRLF line endings
      // must both extract and finalize receipts across pages cleanly.
      const multiPageCrlf = run(['3001', '3002'], {
        STUB_MULTIPAGE_COMMENTS: '1',
        STUB_CRLF: '1',
      });
      expect(multiPageCrlf.patches.map((p) => p.id)).toEqual(['1', '7', '5']);

      // Exact-line + header-scope live re-read: an inline mention in the header
      // OR a verbatim running marker quoted AFTER the blank line must NOT PATCH.
      const inlineQuote = run(['3001'], { STUB_LIVE_INLINE_QUOTE: '1' });
      expect(inlineQuote.patches).toEqual([]);
      const bodyQuoted = run(['3001'], { STUB_LIVE_BODY_QUOTED: '1' });
      expect(bodyQuoted.patches).toEqual([]);

      // R3-8: a FAILED re-read is not an already-finalized receipt.
      const reReadFail = run(['3001'], { STUB_REREAD_FAIL: '1' }, 1);
      expect(reReadFail.patches).toEqual([]);
      expect(reReadFail.reReadCalls).toEqual(['1', '1', '1', '7', '7', '7']);
      expect(reReadFail.sleepArgs).toEqual(['2', '2', '2', '2']);
      expect(reReadFail.stderr).toContain('HTTP 502');
      expect(reReadFail.stdout).toContain(
        '::warning::Could not re-read receipt 1 for run 3001',
      );
      expect(reReadFail.summary).toContain('not finalized');
    });
  });

  it('retries transient read failures and reports exhausted retries', () => {
    withFinalizer((run) => {
      // A first-read failure of the PR/listing/receipt/in-loop reads is retried, not fatal.
      const prBlip = run(['3001'], { STUB_FINAL_PR_STATE: 'fail_once' });
      expect(prBlip.patches.map((p) => p.id)).toEqual(['1', '7']);
      expect(prBlip.prStateCalls).toBe(4);
      expect(prBlip.sleepArgs).toEqual(['2']);
      const listBlip = run(['3001'], { STUB_LIST_BLIP: '1' });
      expect(listBlip.patches.map((p) => p.id)).toEqual(['1', '7']);
      expect(listBlip.listCalls).toBe(2);
      expect(listBlip.sleepArgs).toEqual(['2']);
      const rereadBlip = run(['3001'], { STUB_REREAD_BLIP: '1' });
      expect(rereadBlip.patches.map((p) => p.id)).toEqual(['1', '7']);
      expect(rereadBlip.reReadCalls).toEqual(['1', '1', '7']);
      expect(rereadBlip.sleepArgs).toEqual(['2']);
      const runNowBlip = run(['3001'], { STUB_FINAL_RUN_STATE: 'fail_once' });
      expect(runNowBlip.patches.map((p) => p.id)).toEqual(['1', '7']);
      expect(runNowBlip.runStateReads).toEqual(['3001', '3001', '3001']);
      expect(runNowBlip.sleepArgs).toEqual(['2']);
      const prInLoopBlip = run(['3001'], {
        STUB_FINAL_PR_STATE: 'closed_then_blip',
      });
      expect(prInLoopBlip.patches.map((p) => p.id)).toEqual(['1', '7']);
      expect(prInLoopBlip.prStateCalls).toBe(4);
      expect(prInLoopBlip.sleepArgs).toEqual(['2']);
      // In-loop PR state unreadable after retries skips THAT receipt, marks
      // failure, and still finalizes the next receipt rather than aborting.
      const prInLoopFail = run(
        ['3001'],
        { STUB_FINAL_PR_STATE: 'closed_then_fail_first_receipt' },
        1,
      );
      expect(prInLoopFail.patches.map((p) => p.id)).toEqual(['7']);
      expect(prInLoopFail.prStateCalls).toBe(5);
      expect(prInLoopFail.summary).toContain(
        'Could not re-confirm PR state for receipt 1; not finalized.',
      );
    });
  });

  it('protects reopened PRs and reports refused or throttled updates', () => {
    withFinalizer((run) => {
      // R5-1: entry read closed, reopen on the very next read BEFORE PATCH:
      // no receipt is rewritten onto an open PR.
      const midReopen = run(['3001'], {
        STUB_FINAL_PR_STATE: 'closed_then_open',
      });
      expect(midReopen.patches).toEqual([]);
      expect(midReopen.summary).toContain(
        'reopened during finalization; no more receipts rewritten',
      );
      const lateReopen = run(['3001'], {
        STUB_FINAL_PR_STATE: 'closed_then_open_late',
      });
      expect(lateReopen.patches.map((p) => p.id)).toEqual(['1']);
      expect(lateReopen.reReadCalls).toEqual(['1', '7']);
      expect(lateReopen.prStateCalls).toBe(3);
      const lateReopenNextRun = run(['3001', '3002'], {
        STUB_FINAL_PR_STATE: 'closed_then_open_late',
      });
      expect(lateReopenNextRun.patches.map((p) => p.id)).toEqual(['1']);
      expect(lateReopenNextRun.runStateReads).toEqual(['3001', '3001']);

      // R4-1: a PR reopened before the finalize step must not get a notice
      // asserting it is closed, even for an already-completed run.
      const reopened = run(['3001'], { STUB_FINAL_PR_STATE: 'open' });
      expect(reopened.patches).toEqual([]);
      expect(reopened.summary).toContain('is open, not closed; skipping');
      const stateFail = run(['3001'], { STUB_FINAL_PR_STATE: 'fail' }, 1);
      expect(stateFail.patches).toEqual([]);
      expect(stateFail.prStateCalls).toBe(3);
      expect(stateFail.sleepArgs).toEqual(['2', '2']);
      expect(stateFail.stderr).toContain('HTTP 502');
      // Non-enum HTTP-200 bodies (e.g. proxy HTML) must fail closed, never be
      // misread as "PR reopened" and exit 0.
      const stateGarbage = run(
        ['3001'],
        { STUB_FINAL_PR_STATE: '<html>proxy</html>' },
        1,
      );
      expect(stateGarbage.patches).toEqual([]);
      expect(stateGarbage.stdout).toContain('Unexpected PR state');
      const inLoopGarbage = run(
        ['3001'],
        { STUB_FINAL_PR_STATE: 'closed_then_garbage' },
        1,
      );
      expect(inLoopGarbage.patches.map((p) => p.id)).toEqual(['7']);
      expect(inLoopGarbage.stdout).toContain('Unexpected PR state');

      // Race guard: the publisher finalized the receipt after the listing
      // was taken. The re-read must show that and leave the report alone.
      const raced = run(['3001'], { STUB_LIVE_FINALIZED: '1' });
      expect(raced.patches).toEqual([]);

      // A refused PATCH is surfaced, never swallowed.
      const patchFail = run(['3001'], { STUB_PATCH_FAIL: '1' }, 1);
      expect(patchFail.stdout).toContain(
        '::warning::Could not finalize running receipt 1 for run 3001.',
      );
      expect(patchFail.summary).toContain(
        'Could not finalize running receipt 1',
      );
      const patchThrottled = run(['3001'], { STUB_PATCH_RATE_LIMIT_ONCE: '1' });
      expect(patchThrottled.patches.map((p) => p.id)).toEqual(['1', '1', '7']);
      expect(patchThrottled.sleepArgs).toEqual(['20']);
    });
  });
});
