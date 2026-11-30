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
      "  'api user'*) printf '%s\\n' bot ;;",
      '  \'api --paginate\'*) printf \'%s\\n\' "{\\"user\\":{\\"login\\":\\"bot\\"},\\"commit_id\\":\\"$EXPECTED_HEAD_SHA\\"}" ;;',
      'esac',
    ].join('\n') + '\n',
  );
  chmodSync(join(bin, 'gh'), 0o755);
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
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    LOG: log,
    GH_STATE: stateFile,
    GH_VIEW_FAIL: join(dir, 'view-fail'),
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
    env,
    run: (extra = {}) =>
      execFileSync(process.execPath, [script, input], {
        env: { ...env, ...extra },
        cwd: dir,
        encoding: 'utf8',
      }),
    logText: () => readFileSync(log, 'utf8'),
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
        },
      }),
    );
    f.run({
      REVIEW_COMPLETED: 'true',
      SUPERSEDE_DOCS_ONLY: 'true',
      BADGE_STATUS: '1',
    });
    const log = f.logText();
    assert.match(
      log,
      /npm run dev -- review submit --pr 17 --repo org\/repo .*--user-authorized --comment-only/,
    );
    assert.doesNotMatch(log, /gh api .*pulls.*reviews/);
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
    assert.doesNotMatch(log, /gh pr comment/);
    assert.doesNotMatch(log, /gh api --paginate/);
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
