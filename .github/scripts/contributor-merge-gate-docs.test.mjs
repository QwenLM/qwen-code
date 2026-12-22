/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const read = (p) => readFileSync(root + p, 'utf8');

// The contributor guide restates the lane's skip rule and automatic trigger in
// four prose copies (two pages, two languages). Both pages are routed through
// GITHUB_CI_ONLY_FILES so this dep-free helper runs on page-only edits too.
const PAGES = [
  { file: 'CONTRIBUTING.md', num: '8' },
  { file: 'docs/developers/contributing.md', num: '7' },
];
const NA_COPIES = [
  {
    lang: 'en',
    marker: 'Deep verification applies to changes it can execute.',
    required: [
      'previous path of any rename',
      'ends in',
      'lowercase',
      'at any depth',
      'An automatic round posts no comment',
      '`@qwen-code /verify`',
    ],
  },
  {
    lang: 'zh',
    marker: '深度验证只针对它能执行的改动。',
    required: [
      '重命名文件的原路径',
      '结尾',
      '小写',
      '任意层级',
      '自动轮次不会为这类 PR 发布评论',
      '`@qwen-code /verify`',
    ],
  },
];
const WRITE_COPIES = [
  {
    lang: 'en',
    marker: '**If you have write access to this repository**',
    terms: [
      'non-draft',
      'branch lives in this repository or in your own personal fork',
      'every push',
    ],
  },
  {
    lang: 'zh',
    marker: '**如果你对本仓库有 write 权限**',
    terms: ['不是 draft', '分支在本仓库或你自己的个人 fork 中', '每次 push'],
  },
];
const STRIPPED_GITHUB_VARS = [
  'GITHUB_OUTPUT',
  'GITHUB_ENV',
  'GITHUB_PATH',
  'GITHUB_STATE',
  'GITHUB_STEP_SUMMARY',
];

function jobLines(workflow, name) {
  const lines = workflow.split('\n');
  const header = `  ${name}:`;
  const starts = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i] === header) starts.push(i);
  }
  assert.equal(starts.length, 1, `exactly one "${name}" job in workflow`);
  const start = starts[0];
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^ {2}[a-z_-]+:$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).filter((l) => !/^\s*#/.test(l));
}

function hasGrepFlags(flagStr, requiredSorted) {
  const groups = flagStr.trim().split(/\s+/);
  const letters = new Set();
  for (const g of groups) {
    if (!/^-[a-zA-Z]+$/.test(g)) return false;
    for (const ch of g.slice(1)) letters.add(ch);
  }
  return [...letters].sort().join('') === requiredSorted;
}

function splitTopLevelAlternation(pattern) {
  const parts = [];
  let depth = 0;
  let escaped = false;
  let start = 0;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === '|' && depth === 0) {
      parts.push(pattern.slice(start, i));
      start = i + 1;
    }
  }
  assert.equal(depth, 0, `unbalanced parentheses in pattern: ${pattern}`);
  parts.push(pattern.slice(start));
  return parts;
}

function extractSkipRule(lines, anchorRe, label) {
  const naIndices = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (anchorRe.test(lines[i])) naIndices.push(i);
  }
  assert.equal(naIndices.length, 1, `exactly one ${label} anchor in job`);
  const naIdx = naIndices[0];

  let naBranchIdx = -1;
  let nestedIf = 0;
  for (let i = naIdx - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trim();
    if (trimmed === 'fi') {
      nestedIf += 1;
    } else if (/^if\s+/.test(trimmed)) {
      if (nestedIf > 0) {
        nestedIf -= 1;
      } else {
        naBranchIdx = i;
        break;
      }
    } else if (nestedIf === 0 && /^elif\s+/.test(trimmed)) {
      naBranchIdx = i;
      break;
    }
  }
  assert.ok(naBranchIdx >= 0, `enclosing if/elif for ${label} not found`);
  const indent = lines[naBranchIdx].match(/^(\s*)/)[1];

  let startIdx = naBranchIdx;
  if (!lines[naBranchIdx].startsWith(`${indent}if `)) {
    startIdx = -1;
    for (let i = naBranchIdx - 1; i >= 0; i -= 1) {
      if (lines[i].startsWith(`${indent}if `)) {
        startIdx = i;
        break;
      }
    }
    assert.ok(startIdx >= 0, `opening if for ${label} block not found`);
  }

  let endIdx = -1;
  for (let i = naIdx + 1; i < lines.length; i += 1) {
    if (lines[i].trimEnd() === `${indent}fi`) {
      endIdx = i;
      break;
    }
  }
  assert.ok(endIdx >= 0, `closing fi for ${label} block not found`);

  const blockLines = lines.slice(startIdx, endIdx + 1);
  const branchHeaders = [];
  for (let i = 0; i < blockLines.length; i += 1) {
    const line = blockLines[i];
    if (line.startsWith(`${indent}if `) || line.startsWith(`${indent}elif `)) {
      branchHeaders.push({ line, isNa: startIdx + i === naBranchIdx });
    }
  }

  const naPos = branchHeaders.findIndex((b) => b.isNa);
  assert.ok(
    naPos > 0,
    `${label}: behavioural-path exclusion must precede the inert-extension branch`,
  );

  const naLine = branchHeaders[naPos].line.trim();
  const extBranch = naLine.match(
    /^elif\s+!\s+grep\s+((?:-[a-zA-Z]+\s+)+)'([^']+)'\s+<<<\s+"\$([a-zA-Z_][a-zA-Z0-9_]*)";\s*then$/,
  );
  assert.ok(
    extBranch && hasGrepFlags(extBranch[1], 'Eqv'),
    `${label}: n/a branch must be a negated grep -qvE (any equivalent flag order) over a quoted path-list var, got: ${naLine}`,
  );
  const listVar = extBranch[3];
  const extMatch = extBranch[2].match(/^(?:\\\.|\[\.\])\(([a-z0-9|]+)\)\$$/);
  assert.ok(
    extMatch,
    `${label}: extension allowlist not parsed out of: ${naLine}`,
  );
  const extensions = extMatch[1].split('|');

  // Collect exclusions from every branch preceding the n/a check so a new
  // `elif grep -qE` widens the compared set instead of escaping the guard.
  const prefixes = [];
  for (let i = 0; i < naPos; i += 1) {
    const header = branchHeaders[i].line.trim();
    const pathBranch = header.match(
      /^(?:if|elif)\s+grep\s+((?:-[a-zA-Z]+\s+)+)'([^']+)'\s+<<<\s+"\$([a-zA-Z_][a-zA-Z0-9_]*)";\s*then$/,
    );
    assert.ok(
      pathBranch && hasGrepFlags(pathBranch[1], 'Eq'),
      `${label}: unexpected branch before n/a check: ${header}`,
    );
    assert.equal(
      pathBranch[3],
      listVar,
      `${label}: exclusion branch reads "$${pathBranch[3]}" while n/a branch reads "$${listVar}"`,
    );
    for (const alt of splitTopLevelAlternation(pathBranch[2])) {
      const m = alt.match(/^\(\^\|\/\)([^()|]+)\/$/);
      assert.ok(
        m,
        `${label}: path-exclusion branch must anchor at any depth with (^|/).../: ${alt} (from ${header})`,
      );
      prefixes.push(`${m[1].replace(/\\(.)/g, '$1')}/`);
    }
  }

  return {
    extensions,
    prefixes,
    listVar,
    startIdx,
    endIdx,
    blockScript: blockLines.join('\n'),
  };
}

// The docs-only skip block and its live PR-files producer moved out of the
// `verify` job into the checkout-free pre-flight (Batch 2 / #20562), so the
// rule is parsed where it lives now; the lane it gates is unchanged.
function skipRule() {
  const ruleLines = jobLines(
    read('.github/workflows/qwen-verify-preflight.yml'),
    'preflight',
  );
  const parsed = extractSkipRule(ruleLines, /\bverdict=n\/a\b/, 'verify');

  // Locate the live PR-files producer right above the verify skip block so the
  // end-to-end producer+skip test executes the actual workflow jq & pagination.
  let producerStart = -1;
  for (
    let i = parsed.startIdx - 1;
    i >= Math.max(0, parsed.startIdx - 12);
    i -= 1
  ) {
    if (/gh api .*pulls\/\$\{PR_NUMBER\}\/files/.test(ruleLines[i])) {
      producerStart = i;
      break;
    }
  }
  assert.ok(
    producerStart >= 0,
    'skip-block file-list producer (gh api pulls/${PR_NUMBER}/files) not found',
  );
  const producerAndBlockScript = ruleLines
    .slice(producerStart, parsed.endIdx + 1)
    .join('\n');

  return { ...parsed, producerAndBlockScript };
}

function makeIsolatedEnv(outFile, extra = {}) {
  const childEnv = { ...process.env };
  for (const key of STRIPPED_GITHUB_VARS) delete childEnv[key];
  return {
    ...childEnv,
    GITHUB_OUTPUT: outFile,
    GITHUB_REPOSITORY: 'QwenLM/qwen-code',
    PR_NUMBER: '18653',
    ...extra,
  };
}

function runSkipBlock(blockScript, listVar, files) {
  const dir = mkdtempSync(join(tmpdir(), 'qwen-merge-gate-guard-'));
  const outFile = join(dir, 'github-output.txt');
  writeFileSync(outFile, '', 'utf8');
  try {
    const script = [
      'set -euo pipefail',
      `${listVar}="$FILES"`,
      blockScript,
    ].join('\n');
    const proc = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: makeIsolatedEnv(outFile, { FILES: files }),
    });
    assert.equal(proc.error ?? null, null, `bash failed: ${proc.error}`);
    assert.equal(
      proc.status,
      0,
      `skip block failed (${proc.status}): ${proc.stderr}`,
    );
    const output = readFileSync(outFile, 'utf8');
    if (output.trim() === '') return 'RUN';
    assert.match(output, /^verdict=n\/a$/m, 'n/a skip must write verdict=n/a');
    assert.match(output, /^decision=na$/m, 'n/a skip must write decision=na');
    assert.match(
      proc.stdout,
      /^::notice::/m,
      'n/a skip must emit a ::notice:: line',
    );
    return 'NA';
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runProducerAndSkip(producerAndBlockScript, pages) {
  const jqCheck = spawnSync('jq', ['--version'], { encoding: 'utf8' });
  assert.equal(
    jqCheck.status,
    0,
    `jq must be available to verify the live producer jq program: ${jqCheck.stderr}`,
  );
  const dir = mkdtempSync(join(tmpdir(), 'qwen-merge-gate-producer-'));
  const binDir = join(dir, 'bin');
  mkdirSync(binDir);
  const outFile = join(dir, 'github-output.txt');
  const pagesFile = join(dir, 'pages.json');
  writeFileSync(outFile, '', 'utf8');
  writeFileSync(pagesFile, JSON.stringify(pages), 'utf8');

  // Node stub for `gh api --paginate --jq <expr>` backed by real `jq`, so
  // regressions in pagination, jq `.[]` vs `.[0]`, or `previous_filename` fail
  // through the exact workflow lines.
  const ghStub = join(binDir, 'gh');
  writeFileSync(
    ghStub,
    `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args[0] !== 'api' || !args.some((a) => a.includes('pulls/18653/files'))) {
  process.stderr.write('unexpected gh invocation: ' + args.join(' ') + '\\n');
  process.exit(2);
}
const paginate = args.includes('--paginate');
let jqExpr = null;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--jq' || args[i] === '-q') jqExpr = args[i + 1] ?? null;
  else if (args[i].startsWith('--jq=')) jqExpr = args[i].slice('--jq='.length);
}
const pages = JSON.parse(fs.readFileSync(process.env.GH_STUB_PAGES, 'utf8'));
const served = paginate ? pages : pages.slice(0, 1);
const stream = served.map((p) => JSON.stringify(p)).join('\\n') + '\\n';
if (!jqExpr) {
  process.stdout.write(stream);
  process.exit(0);
}
const res = spawnSync('jq', ['-r', jqExpr], { input: stream, encoding: 'utf8' });
if (res.status !== 0) {
  process.stderr.write(res.stderr || 'jq failed\\n');
  process.exit(res.status || 1);
}
process.stdout.write(res.stdout);
`,
    'utf8',
  );
  chmodSync(ghStub, 0o755);

  try {
    const script = ['set -euo pipefail', producerAndBlockScript].join('\n');
    const proc = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: makeIsolatedEnv(outFile, {
        GH_STUB_PAGES: pagesFile,
        PATH: `${binDir}:${process.env.PATH || ''}`,
      }),
    });
    assert.equal(proc.error ?? null, null, `bash failed: ${proc.error}`);
    assert.equal(
      proc.status,
      0,
      `producer+skip failed (${proc.status}): ${proc.stderr}`,
    );
    const output = readFileSync(outFile, 'utf8');
    if (output.trim() === '') return 'RUN';
    assert.match(output, /^verdict=n\/a$/m, 'n/a skip must write verdict=n/a');
    assert.match(output, /^decision=na$/m, 'n/a skip must write decision=na');
    assert.match(
      proc.stdout,
      /^::notice::/m,
      'n/a skip must emit a ::notice:: line',
    );
    return 'NA';
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function paragraph(page, marker) {
  const text = read(page);
  const start = text.indexOf(marker);
  assert.ok(start >= 0, `${page} carries "${marker}"`);
  const end = text.indexOf('\n\n', start);
  return text.slice(start, end === -1 ? undefined : end);
}

function extractProseExtensions(para) {
  // Accept backticked `.md`, braced `{.md,.txt,…}`, or plain `.md, .txt` while
  // excluding directory tokens like `.qwen/` and `.github/workflows/`.
  return [
    ...para.matchAll(
      /(?:^|[\s`{(,，、])\.([a-z0-9]+)(?=[`}),，、.。;；\s]|$)/g,
    ),
  ]
    .map((m) => m[1])
    .sort();
}

function mergeGateSection(page, num) {
  const lines = read(page).split('\n');
  const start = lines.findIndex((l) =>
    l.startsWith(`#### ${num}. Meet the Merge Gate`),
  );
  assert.ok(start >= 0, `${page} carries section ${num}`);
  let detailsDepth = 0;
  let inFence = false;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^```/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const opens = (line.match(/<details\b/g) || []).length;
    const closes = (line.match(/<\/details>/g) || []).length;
    if (detailsDepth === 0 && opens === 0 && /^#{1,3} /.test(line)) {
      end = i;
      break;
    }
    detailsDepth = Math.max(0, detailsDepth + opens - closes);
  }
  return lines
    .slice(start, end)
    .join('\n')
    .trim()
    .replace(`#### ${num}.`, '#### N.')
    .replace(`**${num}. `, '**N. ');
}

const tokens = (para, re) => [...para.matchAll(re)].map((m) => m[1]).sort();

describe('contributor merge-gate skip rule stays bound to the lane', () => {
  it('parses non-empty rules, aligns authorize pre-screen, and executes skip & producer unmodified', () => {
    const workflow = read('.github/workflows/qwen-triage.yml');
    const {
      extensions,
      prefixes,
      listVar,
      blockScript,
      producerAndBlockScript,
    } = skipRule();
    assert.ok(extensions.length > 0, 'inert extensions parsed');
    assert.ok(prefixes.length > 0, 'path-exclusion prefixes parsed');

    // Keep authorize's docs-only pre-screen aligned with verify's skip rule.
    const authRule = extractSkipRule(
      jobLines(workflow, 'authorize'),
      /Automatic verify skipped: PR #\$\{PR_NUMBER\} changes docs\/assets only/,
      'authorize pre-screen',
    );
    assert.deepEqual(
      [...authRule.extensions].sort(),
      [...extensions].sort(),
      'authorize pre-screen extensions must match verify',
    );
    assert.deepEqual(
      [...authRule.prefixes].sort(),
      [...prefixes].sort(),
      'authorize pre-screen exclusions must match verify',
    );

    for (const ext of extensions) {
      assert.equal(
        runSkipBlock(blockScript, listVar, `docs/sample.${ext}`),
        'NA',
        `.${ext} must classify n/a`,
      );
      assert.equal(
        runSkipBlock(blockScript, listVar, `docs/sample.${ext.toUpperCase()}`),
        'RUN',
        `uppercase .${ext.toUpperCase()} must stay eligible`,
      );
    }
    for (const nonInert of [
      'LICENSE',
      'packages/desktop/src-tauri/icons/icon.ico',
      'packages/core/src/index.ts',
      'esbuild.config.js',
      'eslint.config.js',
      'package.json',
      'Dockerfile',
      '.npmrc',
    ]) {
      assert.equal(
        runSkipBlock(blockScript, listVar, nonInert),
        'RUN',
        `${nonInert} must not classify n/a`,
      );
    }
    for (const prefix of prefixes) {
      assert.equal(
        runSkipBlock(blockScript, listVar, `${prefix}README.md`),
        'RUN',
        `root ${prefix} must override inert extension`,
      );
      assert.equal(
        runSkipBlock(
          blockScript,
          listVar,
          `packages/example/${prefix}README.md`,
        ),
        'RUN',
        `nested ${prefix} must override inert extension`,
      );
    }
    assert.equal(
      runSkipBlock(blockScript, listVar, 'docs/a.md\ndocs/b.png'),
      'NA',
      'multi-file all-inert list must classify n/a',
    );
    assert.equal(
      runSkipBlock(
        blockScript,
        listVar,
        'docs/a.md\npackages/core/src/index.ts',
      ),
      'RUN',
      'multi-file list mixing docs and code must stay eligible',
    );
    assert.equal(
      runSkipBlock(
        blockScript,
        listVar,
        'docs/a.md\npackages/cua-driver/scripts/README.md',
      ),
      'RUN',
      'multi-file list mixing docs and nested scripts must stay eligible',
    );

    // End-to-end producer + skip block execution via stub `gh` + real `jq`.
    assert.equal(
      runProducerAndSkip(producerAndBlockScript, [
        [{ filename: 'docs/a.md' }],
        [{ filename: 'docs/b.png' }],
      ]),
      'NA',
      'two-page docs-only PR must classify n/a',
    );
    assert.equal(
      runProducerAndSkip(producerAndBlockScript, [
        [{ filename: 'docs/a.md' }],
        [{ filename: 'packages/core/src/index.ts' }],
      ]),
      'RUN',
      'code file on page 2 must stay eligible (requires --paginate)',
    );
    assert.equal(
      runProducerAndSkip(producerAndBlockScript, [
        [{ filename: 'docs/a.md' }, { filename: 'packages/core/src/index.ts' }],
      ]),
      'RUN',
      'second file on page 1 must stay eligible (catches .[0] jq regression)',
    );
    assert.equal(
      runProducerAndSkip(producerAndBlockScript, [
        [
          {
            filename: 'docs/foo.md',
            previous_filename: 'packages/core/src/foo.ts',
          },
        ],
      ]),
      'RUN',
      'renaming code to docs must stay eligible via previous_filename',
    );
  });

  for (const { file: page } of PAGES) {
    for (const { lang, marker, required } of NA_COPIES) {
      it(`${page} (${lang}) matches the lane's skip rule, anchoring, and comment form`, () => {
        const { extensions, prefixes } = skipRule();
        const para = paragraph(page, marker);
        assert.deepEqual(extractProseExtensions(para), [...extensions].sort());
        assert.deepEqual(tokens(para, /`([^`]+\/)`/g), [...prefixes].sort());
        for (const phrase of required) {
          assert.ok(
            para.includes(phrase),
            `${page} (${lang}) must state "${phrase}"`,
          );
        }
      });
    }
  }

  it('keeps the automatic-verify trigger and silent n/a publisher aligned with all four copies', () => {
    const workflow = read('.github/workflows/qwen-triage.yml');
    const onBlock = workflow.slice(0, workflow.indexOf('\njobs:'));
    const targetTypes = onBlock.match(
      /^ {2}pull_request_target:\n {4}types:[^\n]*\n(?: {6}- [^\n]*\n)*/m,
    )?.[0];
    for (const action of [
      'opened',
      'synchronize',
      'reopened',
      'ready_for_review',
    ]) {
      assert.ok(
        targetTypes?.includes(`'${action}'`),
        `pull_request_target must receive the ${action} automatic-verify event`,
      );
    }

    const auth = jobLines(workflow, 'authorize').join('\n');
    const autoGate = `if [ "$VERIFY_ON_PUSH_DISABLED" = 'true' ]; then`;
    const autoStart = auth.indexOf(autoGate);
    assert.ok(autoStart >= 0, 'automatic verify gate start not found');
    const autoEnd = auth.indexOf('case "$EVENT_NAME" in', autoStart);
    assert.ok(autoEnd > autoStart, 'automatic verify gate end not found');
    const autoBlock = auth.slice(autoStart, autoEnd);
    assert.match(
      autoBlock,
      /^\s*opened\|synchronize\|reopened\|ready_for_review\)\s*;;$/m,
      'automatic verify push/PR action set',
    );
    assert.match(
      autoBlock,
      /^\s*if \[ "\$PR_DRAFT" = 'true' \]; then\n[\s\S]*?^\s*exit 0\n^\s*fi$/m,
      'automatic verify skips draft PRs and exits',
    );
    assert.match(
      autoBlock,
      /^\s*if \[ "\$PR_HEAD_REPO" != "\$GITHUB_REPOSITORY" \]; then\n[\s\S]*?\[ "\$\{PR_HEAD_OWNER_TYPE:-\}" != 'User' \][\s\S]*?\[ "\$pr_head_owner_lc" != "\$pr_author_lc" \][\s\S]*?^\s*exit 0\n[\s\S]*?^\s*is_author_personal_fork=true\n^\s*fi$/m,
      'automatic verify requires a same-repo branch or an author-owned personal User fork and exits otherwise',
    );
    assert.match(
      autoBlock,
      /^\s*case "\$author_perm" in\n^\s*admin\|maintain\|write\)\n[\s\S]*?if \[ "\$is_author_personal_fork" = true \]; then[\s\S]*?PR_SENDER[\s\S]*?^\s*echo "verify_lane=true" >> "\$GITHUB_OUTPUT"$/m,
      'automatic verify gates verify_lane=true on write permission (plus sender write on personal forks)',
    );
    assert.match(
      autoBlock,
      /^\s*\*\) exit 0 ;;$/m,
      'non-matching PR actions exit before verification',
    );

    const publishLines = jobLines(workflow, 'publish-verify');
    const silentStartIdx = publishLines.findIndex((l) =>
      /^\s*if \[ "\$\{AUTOMATIC_ROUND:-false\}" = 'true' \]/.test(l),
    );
    assert.ok(silentStartIdx >= 0, 'automatic n/a publisher gate not found');
    const silentIndent = publishLines[silentStartIdx].match(/^(\s*)/)[1];
    let silentEndIdx = -1;
    for (let i = silentStartIdx + 1; i < publishLines.length; i += 1) {
      if (publishLines[i].trimEnd() === `${silentIndent}fi`) {
        silentEndIdx = i;
        break;
      }
    }
    assert.ok(silentEndIdx > silentStartIdx, 'silent publisher fi not found');
    const silentBlock = publishLines
      .slice(silentStartIdx, silentEndIdx + 1)
      .join('\n');
    assert.match(
      silentBlock,
      /\[ "\$\{VERDICT:-\}" = 'n\/a' \][^\n]*\n[^\n]*no notice posted[^\n]*\n\s*exit 0$/m,
      'automatic n/a round must log no notice posted and immediately exit 0',
    );
    assert.doesNotMatch(
      silentBlock,
      /\bgh (?:api|pr comment)\b/,
      'silent automatic n/a block must not post to GitHub',
    );

    for (const { file: page } of PAGES) {
      for (const { lang, marker, terms } of WRITE_COPIES) {
        const para = paragraph(page, marker);
        for (const term of terms) {
          assert.ok(
            para.includes(term),
            `${page} (${lang}) write-access paragraph must state "${term}"`,
          );
        }
      }
    }
  });

  it('keeps both contributor guides identical across the merge-gate section', () => {
    assert.equal(
      mergeGateSection(PAGES[0].file, PAGES[0].num),
      mergeGateSection(PAGES[1].file, PAGES[1].num),
    );
  });

  it('stays registered in both Linux CI helper batteries', () => {
    const ci = read('.github/workflows/ci.yml');
    for (const key of ['HELPER_TESTS_DEP_FREE', 'HELPER_TESTS']) {
      const m = ci.match(new RegExp(`^ {2}${key}: '([^']+)'$`, 'm'));
      assert.ok(m, `${key} list not found in ci.yml`);
      assert.ok(
        m[1]
          .split(/\s+/)
          .includes('.github/scripts/contributor-merge-gate-docs.test.mjs'),
        `guard must be registered in ${key}`,
      );
    }
  });
});
