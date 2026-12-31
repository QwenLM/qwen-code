import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'review-publish-comment.mjs');
const head = 'a'.repeat(40);
const runUrl = 'https://ci.test/run/1';
const pipelineReviewBody = 'Review body.\n\n_— model via Qwen Code /review_';

function fixture({ fallbackMarker = '<!-- qwen-review-fallback -->' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'review-publish-'));
  const log = join(dir, 'log');
  writeFileSync(log, '');
  const stateFile = join(dir, 'state');
  // The `pr state` answers, one per call; the last one repeats. This keeps a
  // pre-submit snapshot distinguishable from a post-submit re-read (R3-10).
  writeFileSync(
    stateFile,
    `${JSON.stringify({ state: 'OPEN', headRefOid: head })}\n`,
  );
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'gh'),
    [
      '#!/bin/bash',
      'printf "gh %s\\n" "$*" >> "$LOG"',
      'case "$*" in',
      "  'pr view'*'--json state,headRefOid'*)",
      '    if [ -f "$GH_VIEW_FAIL" ]; then',
      '      rm -f "$GH_VIEW_FAIL"',
      '      exit 1',
      '    fi',
      '    answer="$(head -n1 "$GH_STATE")"',
      '    if [ "$(wc -l < "$GH_STATE")" -gt 1 ]; then',
      '      tail -n +2 "$GH_STATE" > "$GH_STATE.next" && mv "$GH_STATE.next" "$GH_STATE"',
      '    fi',
      '    printf "%s\\n" "$answer"',
      '    ;;',
      "  'api user'*)",
      '    if [ -f "$GH_USER_FAIL" ]; then',
      '      rm -f "$GH_USER_FAIL"',
      '      exit 1',
      '    fi',
      "    printf '%s\\n' bot ;;",
      "  'api --paginate'*'issues/17/comments'*) cat \"$GH_COMMENTS\" ;;",
      "  'api --paginate'*'pulls/17/reviews'*)",
      '    if [ -f "$GH_REVIEWS_FAIL_ALWAYS" ]; then exit 1; fi',
      '    if [ -f "$GH_REVIEWS_FAIL" ]; then',
      '      rm -f "$GH_REVIEWS_FAIL"',
      '      exit 1',
      '    fi',
      '    empty=0',
      // A lagging listing: the first N reads answer "nothing there yet", which
      // is what read-after-write lag looks like from the caller's side.
      '    if [ -f "$GH_REVIEWS_LAG" ]; then',
      '      n=$(cat "$GH_REVIEWS_LAG")',
      '      if [ "$n" -gt 0 ]; then',
      '        n=$((n-1))',
      '        printf "%s" "$n" > "$GH_REVIEWS_LAG"',
      '        if [ "$n" -eq 0 ]; then rm -f "$GH_REVIEWS_LAG"; fi',
      '        empty=1',
      '      fi',
      '    fi',
      // A real submit is what creates this run's review, so the fixture lets a
      // test swap in the post-submit listing once this read has answered.
      '    listing=$(cat "$GH_REVIEWS")',
      '    if [ -f "$GH_REVIEWS_AFTER" ]; then cat "$GH_REVIEWS_AFTER" > "$GH_REVIEWS"; fi',
      '    if [ "$empty" -eq 1 ]; then exit 0; fi',
      '    printf "%s\\n" "$listing"',
      '    ;;',
      "  'pr comment'*)",
      '    if [ -f "$GH_COMMENT_FAIL" ]; then exit 1; fi',
      '    ;;',
      'esac',
    ].join('\n') + '\n',
  );
  chmodSync(join(bin, 'gh'), 0o755);
  // The publisher's bounded retry sleeps between attempts; a real sleep would
  // put ten seconds of wall clock in the pre-install helper lane (R4-6).
  writeFileSync(
    join(bin, 'sleep'),
    '#!/bin/bash\nprintf "sleep %s\\n" "$*" >> "$LOG"\n',
  );
  chmodSync(join(bin, 'sleep'), 0o755);
  const commentsFile = join(dir, 'comments.json');
  writeFileSync(commentsFile, '');
  // The publisher's review-list snapshot: empty means "this head has no review
  // of ours yet", which is the normal first-run state (R5-1).
  const reviewsFile = join(dir, 'reviews.json');
  writeFileSync(reviewsFile, '');
  writeFileSync(
    join(bin, 'npm'),
    '#!/bin/bash\nprintf "npm %s\\n" "$*" >> "$LOG"\nexit "${NPM_STATUS:-0}"\n',
  );
  chmodSync(join(bin, 'npm'), 0o755);
  const workspace = join(dir, 'workspace');
  mkdirSync(join(workspace, '.github', 'scripts'), { recursive: true });
  mkdirSync(join(workspace, '.github', 'workflows'), { recursive: true });
  writeFileSync(
    join(workspace, '.github', 'scripts', 'upsert-bot-comment.sh'),
    '#!/bin/bash\nprintf "upsert-bot-comment.sh %s\\n" "$*" >> "$LOG"\nexit "${BADGE_STATUS:-0}"\n',
  );
  chmodSync(
    join(workspace, '.github', 'scripts', 'upsert-bot-comment.sh'),
    0o755,
  );
  // The dedup marker is read from the workflow's single definition, so the
  // fixture carries one too (R3-12).
  writeFileSync(
    join(workspace, '.github', 'workflows', 'qwen-code-pr-review.yml'),
    `env:\n  FALLBACK_MARKER: '${fallbackMarker}'\n`,
  );
  const input = join(dir, 'input');
  mkdirSync(input);
  writeFileSync(
    join(input, 'qwen-review-pr-17-review.json'),
    JSON.stringify({ commit_id: head, comments: [], state: {} }),
  );
  const outputFile = join(dir, 'github-output');
  writeFileSync(outputFile, '');
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    LOG: log,
    GH_STATE: stateFile,
    GH_COMMENTS: commentsFile,
    GH_REVIEWS: reviewsFile,
    GH_REVIEWS_AFTER: join(dir, 'reviews-after.json'),
    GH_REVIEWS_FAIL: join(dir, 'reviews-fail'),
    GH_REVIEWS_FAIL_ALWAYS: join(dir, 'reviews-fail-always'),
    GH_REVIEWS_LAG: join(dir, 'reviews-lag'),
    GH_USER_FAIL: join(dir, 'user-fail'),
    GH_VIEW_FAIL: join(dir, 'view-fail'),
    GH_COMMENT_FAIL: join(dir, 'comment-fail'),
    GITHUB_OUTPUT: outputFile,
    CI_CURRENT_HEAD: head,
    GITHUB_REPOSITORY: 'org/repo',
    PR_NUMBER: '17',
    EXPECTED_HEAD_SHA: head,
    GITHUB_WORKSPACE: workspace,
    RUNNER_TEMP: dir,
    RUN_URL: runUrl,
  };
  return {
    dir,
    log,
    stateFile,
    outputFile,
    env,
    run: (extra = {}) =>
      execFileSync(process.execPath, [script, input], {
        env: { ...env, ...extra },
        cwd: dir,
        encoding: 'utf8',
      }),
    logText: () => readFileSync(log, 'utf8'),
    outputText: () => readFileSync(outputFile, 'utf8'),
  };
}

test('validates artifact identity before invoking the trusted CLI', () => {
  const f = fixture();
  try {
    const draft = join(f.dir, 'input', 'qwen-review-pr-17-review.json');
    const single = { path: 'src.js', line: 1, body: 'Suggestion' };
    const range = { path: 'src.js', line: 4, start_line: 2, body: 'Range' };
    const comments = [{ ...single, start_line: 1, id: 'R1-1' }, range];
    writeFileSync(
      draft,
      JSON.stringify({
        commit_id: head,
        comments,
        event: 'APPROVE',
        body: 'Agent-authored review body',
        state: {
          modelId: 'review-model',
          planPath: 'agent-plan.json',
          findingsPath: 'agent-findings.json',
          lintDiffPath: 'agent-diff.txt',
          ledgerPrNumber: 999,
          prevLedger: { round: 99 },
          isolatedForkPublication: true,
        },
      }),
    );
    f.run({
      REVIEW_COMPLETED: 'true',
      SUPERSEDE_DOCS_ONLY: 'true',
    });
    const log = f.logText();
    assert.match(
      log,
      /npm run dev -- review submit --pr 17 --repo org\/repo .*--user-authorized --comment-only/,
    );
    // The dedup snapshot is read exactly once, before the submit; the anchor
    // re-check is the salvage leg's business, not the main path's (R5-1).
    assert.equal(log.match(/pulls\/17\/reviews/g)?.length, 1);
    // The supersede call must PATCH the badge, never POST one on a PR that
    // never had it (R4-7).
    assert.match(
      f.logText(),
      /upsert-bot-comment\.sh org\/repo 17 <!-- qwen-review docs-only-medium --> .*qwen-review-relay\.md --update-only/,
    );
    assert.deepEqual(JSON.parse(readFileSync(draft, 'utf8')), {
      commit_id: head,
      comments: [single, { ...range, side: 'RIGHT', start_side: 'RIGHT' }],
      state: { modelId: 'review-model' },
    });
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('keeps a salvaged review pinned to the old head', () => {
  const f = fixture();
  try {
    writeFileSync(
      f.stateFile,
      `${JSON.stringify({ state: 'OPEN', headRefOid: 'b'.repeat(40) })}\n`,
    );
    // What the CLI's submit leaves behind: a review of ours anchored to the
    // trusted head (here it is the stale head being salvaged).
    writeFileSync(
      f.env.GH_REVIEWS_AFTER,
      `${JSON.stringify({ id: 11, user: { login: 'bot' }, commit_id: head, body: pipelineReviewBody })}\n`,
    );
    f.run({
      REVIEW_COMPLETED: 'true',
      SUPERSEDE_DOCS_ONLY: 'true',
      ALLOW_STALE: 'true',
    });
    assert.doesNotMatch(f.logText(), /upsert-bot-comment/);
    assert.match(f.logText(), /gh pr comment 17.*qwen-review-salvaged a{40}/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('reports a missing draft without running the publication CLI', () => {
  const f = fixture();
  try {
    rmSync(join(f.dir, 'input', 'qwen-review-pr-17-review.json'));
    assert.throws(
      () => f.run({ REVIEW_COMPLETED: 'true' }),
      /missing or invalid review draft/,
    );
    const log = f.logText();
    assert.match(log, /did not produce a usable draft/);
    assert.doesNotMatch(log, /npm run dev/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('refuses an artifact for a different commit', () => {
  const f = fixture();
  try {
    writeFileSync(
      join(f.dir, 'input', 'qwen-review-pr-17-review.json'),
      JSON.stringify({ commit_id: 'b'.repeat(40) }),
    );
    assert.throws(
      () => f.run({ REVIEW_COMPLETED: 'true' }),
      /not pinned to the trusted head/,
    );
    assert.doesNotMatch(f.logText(), /npm run dev/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('refuses an oversized draft even though it parses and matches the head', () => {
  // The size cap is the one arm nothing exercised: a valid, correctly pinned
  // JSON draft just past 8 MB is what a hijacked or runaway agent produces,
  // and dropping the `stat.size` clause left the whole suite green.
  const f = fixture();
  try {
    const draft = JSON.stringify({ commit_id: head, comments: [], state: {} });
    const pad = 8 * 1024 * 1024 + 1 - Buffer.byteLength(draft);
    writeFileSync(
      join(f.dir, 'input', 'qwen-review-pr-17-review.json'),
      `${draft}${' '.repeat(Math.max(pad, 1))}`,
    );
    assert.throws(
      () => f.run({ REVIEW_COMPLETED: 'true' }),
      /missing or invalid review draft/,
    );
    const log = f.logText();
    assert.match(log, /did not produce a usable draft/);
    assert.doesNotMatch(log, /npm run dev/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('skips a superseded head without submitting, and resumes once stale is allowed', () => {
  const f = fixture();
  try {
    writeFileSync(
      f.stateFile,
      `${JSON.stringify({ state: 'OPEN', headRefOid: 'b'.repeat(40) })}\n`,
    );
    // Not a salvage: the moved head is a superseded review, and neither the
    // CLI nor a comment may run (R3-14).
    f.run({ REVIEW_COMPLETED: 'true' });
    assert.doesNotMatch(f.logText(), /npm run dev/);
    assert.doesNotMatch(f.logText(), /gh pr comment/);
    // The same head under ALLOW_STALE is the salvage leg, which does submit.
    // It also re-reads the review list afterwards, so the review that submit
    // creates has to exist by the time the anchor check runs.
    writeFileSync(
      f.env.GH_REVIEWS_AFTER,
      `${JSON.stringify({ id: 12, user: { login: 'bot' }, commit_id: head, body: pipelineReviewBody })}\n`,
    );
    f.run({ REVIEW_COMPLETED: 'true', ALLOW_STALE: 'true' });
    assert.match(f.logText(), /npm run dev/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('skips a closed target without submitting', () => {
  const f = fixture();
  try {
    writeFileSync(
      f.stateFile,
      `${JSON.stringify({ state: 'CLOSED', headRefOid: head })}\n`,
    );
    f.run({ REVIEW_COMPLETED: 'true' });
    const log = f.logText();
    assert.doesNotMatch(log, /npm run dev/);
    assert.doesNotMatch(log, /gh pr comment/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('retries a transient read failure before giving up on the gate', () => {
  const f = fixture();
  try {
    writeFileSync(f.env.GH_VIEW_FAIL, '');
    f.run({ REVIEW_COMPLETED: 'true' });
    assert.match(f.logText(), /npm run dev/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('names a head that moved during the long submit', () => {
  // The submit is minutes long: the gate's snapshot says `head`, the author
  // pushes `moved` while it runs, and the review lands pinned to the OLD head.
  // The post-submit re-read is the only place that notices (R4-23), and
  // discarding it presented a stale review as current with a green run.
  const headB = 'c'.repeat(40);
  const f = fixture();
  try {
    writeFileSync(
      f.stateFile,
      `${JSON.stringify({ state: 'OPEN', headRefOid: head })}\n` +
        `${JSON.stringify({ state: 'OPEN', headRefOid: headB })}\n`,
    );
    writeFileSync(
      f.env.GH_REVIEWS_AFTER,
      `${JSON.stringify({ id: 31, user: { login: 'bot' }, commit_id: head, body: pipelineReviewBody })}\n`,
    );
    f.run({ REVIEW_COMPLETED: 'true' });
    const log = f.logText();
    assert.match(log, /npm run dev/);
    assert.match(log, /qwen-review-salvaged/);
    assert.match(log, new RegExp(`The current head is\\s+\`${headB}\``));
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('posts no stale note when the head did not move', () => {
  // Polarity: a comparison that always fires would annotate every review.
  const f = fixture();
  try {
    f.run({ REVIEW_COMPLETED: 'true' });
    assert.doesNotMatch(f.logText(), /qwen-review-salvaged/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a review that closed during the long submit posts nothing more', () => {
  const f = fixture();
  try {
    writeFileSync(
      f.stateFile,
      `${JSON.stringify({ state: 'OPEN', headRefOid: head })}\n` +
        `${JSON.stringify({ state: 'CLOSED', headRefOid: head })}\n`,
    );
    f.run({ REVIEW_COMPLETED: 'true', ALLOW_STALE: 'true' });
    const log = f.logText();
    assert.match(log, /npm run dev/);
    // Every read after the submit is skipped: the target is closed, so neither
    // the anchor re-check nor the salvage notice may run. The dedup snapshot
    // taken before the submit is not one of those reads.
    const afterSubmit = log.slice(log.indexOf('npm run dev'));
    assert.doesNotMatch(afterSubmit, /gh api --paginate/);
    assert.doesNotMatch(afterSubmit, /gh pr comment/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a CLI refusal fails publication without a salvage notice', () => {
  const f = fixture();
  try {
    assert.throws(() =>
      f.run({
        REVIEW_COMPLETED: 'true',
        ALLOW_STALE: 'true',
        NPM_STATUS: '3',
      }),
    );
    const log = f.logText();
    assert.match(log, /npm run dev/);
    assert.doesNotMatch(log, /qwen-review-salvaged/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('docs-only relay never invokes the review publisher', () => {
  const f = fixture();
  try {
    f.run({ DOCS_ONLY: 'true', REVIEW_COMPLETED: 'true' });
    const log = f.logText();
    assert.doesNotMatch(log, /npm run dev/);
    assert.match(log, /upsert-bot-comment\.sh/);
    assert.match(f.outputText(), /^published=true$/m);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('failure reporting never invokes the review publisher', () => {
  const f = fixture({ fallbackMarker: '<!-- sentinel -->' });
  try {
    f.run({ REVIEW_FAILED: 'true', FAILURE_REASON: 'sentinel failure' });
    const log = f.logText();
    assert.match(log, /gh pr comment 17[\s\S]*sentinel failure/);
    // The marker is the workflow's single definition, not a copy (R3-12).
    assert.match(log, /<!-- sentinel -->/);
    assert.doesNotMatch(log, /npm run dev/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('failure notice is deduplicated on a multi-line body of this run', () => {
  // The posted body puts the marker on line 1 and the run URL on a later
  // line; matching line-by-line can never see both, so a re-run of the same
  // run id posted a byte-identical duplicate (R4-1).
  const f = fixture();
  try {
    writeFileSync(
      f.env.GH_COMMENTS,
      `${JSON.stringify({
        author: 'bot',
        body: `<!-- qwen-review-fallback -->\n\n**Qwen Code review timed out.** See [workflow logs](${runUrl}).`,
      })}\n`,
    );
    f.run({ REVIEW_FAILED: 'true', FAILURE_KIND: 'timeout' });
    const log = f.logText();
    assert.doesNotMatch(log, /gh pr comment/);
    // The marker on line 1 and the URL on line 3 must match the whole body,
    // not one line of it.
    assert.match(log, /issues\/17\/comments/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a foreign marker comment never suppresses the notice', () => {
  // Only the account this token posts as is a dedup target (R4-19).
  const f = fixture();
  try {
    writeFileSync(
      f.env.GH_COMMENTS,
      `${JSON.stringify({
        author: 'someone-else',
        body: `<!-- qwen-review-fallback -->\n\nSee [workflow logs](${runUrl}).`,
      })}\n`,
    );
    f.run({ REVIEW_FAILED: 'true', FAILURE_KIND: 'timeout' });
    assert.match(f.logText(), /gh pr comment 17/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a failed dedup listing posts nothing', () => {
  // A failed listing must not read as "not posted": posting on it mints a
  // permanent duplicate (R4-24).
  const f = fixture();
  try {
    rmSync(f.env.GH_COMMENTS);
    assert.throws(() =>
      f.run({ REVIEW_FAILED: 'true', FAILURE_KIND: 'timeout' }),
    );
    assert.doesNotMatch(f.logText(), /gh pr comment/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('the salvage notice carries the run URL and is deduplicated', () => {
  const f = fixture();
  try {
    writeFileSync(
      f.stateFile,
      `${JSON.stringify({ state: 'OPEN', headRefOid: 'b'.repeat(40) })}\n`,
    );
    const landed = () =>
      writeFileSync(
        f.env.GH_REVIEWS_AFTER,
        `${JSON.stringify({ id: 13, user: { login: 'bot' }, commit_id: head, body: pipelineReviewBody })}\n`,
      );
    landed();
    f.run({ REVIEW_COMPLETED: 'true', ALLOW_STALE: 'true' });
    assert.match(
      f.logText(),
      /gh pr comment 17[^\n]*\n\n⏳ \*\*Historical-head review\*\*[\s\S]*See \[workflow logs\]/,
    );
    // Second entry into the lane: the note is already on the PR. The review
    // snapshot is rewound because a second REAL attempt would find the first
    // review missing only if it never landed — this leg must reach the notice
    // dedup again, not stop at the head gate (R5-1).
    writeFileSync(
      f.env.GH_COMMENTS,
      `${JSON.stringify({
        author: 'bot',
        body: `<!-- qwen-review-salvaged ${head} -->\n\n⏳ note. See [workflow logs](${runUrl}).`,
      })}\n`,
    );
    writeFileSync(f.env.GH_REVIEWS, '');
    landed();
    const before = f.logText().match(/gh pr comment/g)?.length ?? 0;
    f.run({ REVIEW_COMPLETED: 'true', ALLOW_STALE: 'true' });
    const after = f.logText().match(/gh pr comment/g)?.length ?? 0;
    assert.equal(after, before);
    assert.equal(f.logText().match(/npm run dev/g)?.length, 2);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a re-run never posts a second review for a head this account reviewed', () => {
  // The CLI's receipt lives inside the workspace and a publisher job always
  // checks out a fresh tree, so a re-run used to submit a second review on the
  // same head. The PR's review list is the only durable anchor (R5-1).
  const f = fixture();
  try {
    writeFileSync(
      f.env.GH_REVIEWS,
      `${JSON.stringify({ id: 7, user: { login: 'bot' }, commit_id: head, body: pipelineReviewBody })}\n`,
    );
    // A skip is exit 0, so execFileSync not throwing is part of the assertion.
    const out = f.run({ REVIEW_COMPLETED: 'true' });
    const log = f.logText();
    assert.doesNotMatch(log, /npm run dev/);
    assert.doesNotMatch(log, /gh pr comment/);
    assert.match(out, /already published by this account/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a review by another account never suppresses this head', () => {
  const f = fixture();
  try {
    writeFileSync(
      f.env.GH_REVIEWS,
      `${JSON.stringify({ id: 8, user: { login: 'someone-else' }, commit_id: head })}\n`,
    );
    f.run({ REVIEW_COMPLETED: 'true' });
    assert.match(f.logText(), /npm run dev/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('absorbs a transient failure on each dedup read and still publishes', () => {
  const f = fixture();
  try {
    // Both privileged reads the gate makes fail once; the three-attempt norm
    // has to carry them, or a 5xx turns a finished review into a red job.
    writeFileSync(f.env.GH_USER_FAIL, '');
    writeFileSync(f.env.GH_REVIEWS_FAIL, '');
    f.run({ REVIEW_COMPLETED: 'true' });
    const log = f.logText();
    assert.match(log, /npm run dev/);
    assert.match(log, /sleep 10/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a dedup lookup that keeps failing publishes nothing', () => {
  // Fail closed: an unreadable review list must never be read as "not posted",
  // which is exactly how a duplicate review gets minted (R5-1).
  const f = fixture();
  try {
    writeFileSync(f.env.GH_REVIEWS_FAIL_ALWAYS, '');
    assert.throws(() => f.run({ REVIEW_COMPLETED: 'true' }));
    const log = f.logText();
    assert.doesNotMatch(log, /npm run dev/);
    assert.match(log, /sleep 20/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a re-run that lost the salvage notice still posts the notice', () => {
  // The review landed on an earlier attempt and the job died before the
  // notice: the head gate must skip the submit, not the notice — otherwise the
  // reviewed stale head is never explained (R5-1).
  const f = fixture();
  try {
    writeFileSync(
      f.stateFile,
      `${JSON.stringify({ state: 'OPEN', headRefOid: 'b'.repeat(40) })}\n`,
    );
    writeFileSync(
      f.env.GH_REVIEWS,
      `${JSON.stringify({ id: 21, user: { login: 'bot' }, commit_id: head, body: pipelineReviewBody })}\n`,
    );
    f.run({ REVIEW_COMPLETED: 'true', ALLOW_STALE: 'true' });
    const log = f.logText();
    assert.doesNotMatch(log, /npm run dev/);
    assert.match(log, /gh pr comment 17[^\n]*qwen-review-salvaged a{40}/);
    // And once the notice is on the PR the re-run posts nothing at all.
    writeFileSync(
      f.env.GH_COMMENTS,
      `${JSON.stringify({
        author: 'bot',
        body: `<!-- qwen-review-salvaged ${head} -->\n\n⏳ note. See [workflow logs](${runUrl}).`,
      })}\n`,
    );
    const before = f.logText().match(/gh pr comment/g)?.length ?? 0;
    f.run({ REVIEW_COMPLETED: 'true', ALLOW_STALE: 'true' });
    const after = f.logText().match(/gh pr comment/g)?.length ?? 0;
    assert.equal(after, before);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a review that lands one listing late still publishes the salvage notice', () => {
  // Read-after-write lag on the follow-up listing must not fail a publication
  // whose submit already succeeded.
  const f = fixture();
  try {
    writeFileSync(
      f.stateFile,
      `${JSON.stringify({ state: 'OPEN', headRefOid: 'b'.repeat(40) })}\n`,
    );
    writeFileSync(
      f.env.GH_REVIEWS_AFTER,
      `${JSON.stringify({ id: 22, user: { login: 'bot' }, commit_id: head, body: pipelineReviewBody })}\n`,
    );
    // The head gate's read and the first follow-up read both come back empty.
    writeFileSync(f.env.GH_REVIEWS_LAG, '2');
    f.run({ REVIEW_COMPLETED: 'true', ALLOW_STALE: 'true' });
    const log = f.logText();
    assert.match(log, /npm run dev/);
    assert.match(log, /sleep 2\n/);
    assert.match(log, /gh pr comment 17[^\n]*qwen-review-salvaged a{40}/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a submit whose review never appears fails the publication', () => {
  // The settle window only forgives lag; a review that never shows up is still
  // a failed anchor and must stop the notice (R5-1).
  const f = fixture();
  try {
    writeFileSync(
      f.stateFile,
      `${JSON.stringify({ state: 'OPEN', headRefOid: 'b'.repeat(40) })}\n`,
    );
    assert.throws(
      () => f.run({ REVIEW_COMPLETED: 'true', ALLOW_STALE: 'true' }),
      /not visible on the trusted head/,
    );
    const log = f.logText();
    assert.match(log, /npm run dev/);
    assert.doesNotMatch(log, /gh pr comment/);
    // Three empty answers before giving up: two settle sleeps, no more.
    assert.equal(log.match(/sleep 2\n/g)?.length, 2);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a foreign approval from the shared bot account never suppresses submission', () => {
  // The CI_BOT_PAT account also posts triage and release approvals; matching on
  // author + commit alone silently discarded finished reviews (R8-2).
  const f = fixture();
  try {
    writeFileSync(
      f.env.GH_REVIEWS,
      `${JSON.stringify({ id: 41, user: { login: 'bot' }, commit_id: head, body: 'LGTM, looks ready to ship. ✅' })}\n`,
    );
    f.run({ REVIEW_COMPLETED: 'true' });
    assert.match(f.logText(), /npm run dev/);
    assert.match(f.outputText(), /^published=true$/m);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('a ledger-bearing review from this account suppresses duplicate submission', () => {
  const f = fixture();
  try {
    writeFileSync(
      f.env.GH_REVIEWS,
      `${JSON.stringify({
        id: 42,
        user: { login: 'bot' },
        commit_id: head,
        body: 'No attribution footer.\n\n<!-- qwen-review-ledger {"v":1,"round":1,"findings":[]} -->',
      })}\n`,
    );
    const out = f.run({ REVIEW_COMPLETED: 'true' });
    assert.doesNotMatch(f.logText(), /npm run dev/);
    assert.match(out, /already published by this account/);
    assert.match(f.outputText(), /^published=true$/m);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('docs-only relay failure leaves publication failed for the fallback job', () => {
  const f = fixture();
  try {
    assert.throws(() =>
      f.run({ DOCS_ONLY: 'true', REVIEW_COMPLETED: 'true', BADGE_STATUS: '1' }),
    );
    assert.match(f.logText(), /upsert-bot-comment\.sh/);
    assert.doesNotMatch(f.logText(), /npm run dev/);
    assert.doesNotMatch(f.outputText(), /^published=/m);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('salvage notice failure warns without failing after the review landed', () => {
  const f = fixture();
  try {
    writeFileSync(
      f.stateFile,
      `${JSON.stringify({ state: 'OPEN', headRefOid: 'b'.repeat(40) })}\n`,
    );
    writeFileSync(
      f.env.GH_REVIEWS_AFTER,
      `${JSON.stringify({ id: 43, user: { login: 'bot' }, commit_id: head, body: pipelineReviewBody })}\n`,
    );
    writeFileSync(f.env.GH_COMMENT_FAIL, '');
    f.run({ REVIEW_COMPLETED: 'true', ALLOW_STALE: 'true' });
    assert.match(f.logText(), /npm run dev/);
    assert.match(f.outputText(), /^published=true$/m);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('writes published=false to GITHUB_OUTPUT when skipping a superseded head', () => {
  const f = fixture();
  try {
    writeFileSync(
      f.stateFile,
      `${JSON.stringify({ state: 'OPEN', headRefOid: 'b'.repeat(40) })}\n`,
    );
    f.run({ REVIEW_COMPLETED: 'true' });
    assert.match(f.outputText(), /^published=false$/m);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('passes prior own-account ledger reviews to submit for cross-round continuity', () => {
  const f = fixture();
  try {
    const prevBody =
      'Round 1.\n\n<!-- qwen-review-ledger {"v":1,"round":1,"findings":[{"id":"R1-1","sev":"C","file":"a.ts","line":1,"title":"bug"}]} -->';
    writeFileSync(
      f.env.GH_REVIEWS,
      `${JSON.stringify({
        id: 44,
        state: 'COMMENTED',
        submitted_at: '2026-12-01T00:00:00Z',
        user: { login: 'bot' },
        commit_id: 'b'.repeat(40),
        body: prevBody,
      })}\n`,
    );
    f.run({ REVIEW_COMPLETED: 'true' });
    const log = f.logText();
    assert.match(log, /--prev-reviews .*qwen-review-prev-reviews\.json/);
    const staged = JSON.parse(
      readFileSync(join(f.dir, 'qwen-review-prev-reviews.json'), 'utf8'),
    );
    assert.deepEqual(staged, [
      { body: prevBody, submitted_at: '2026-12-01T00:00:00Z', id: 44 },
    ]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});
