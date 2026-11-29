/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    terms: ['non-draft', 'branch lives in this repository', 'every push'],
  },
  {
    lang: 'zh',
    marker: '**如果你对本仓库有 write 权限**',
    terms: ['不是 draft', '分支在本仓库', '每次 push'],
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

function skipRule(workflow) {
  const lines = jobLines(workflow, 'verify');
  const naIndices = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/\bverdict=n\/a\b/.test(lines[i])) naIndices.push(i);
  }
  assert.equal(
    naIndices.length,
    1,
    'exactly one verdict=n/a assignment inside the verify job',
  );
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
  assert.ok(naBranchIdx >= 0, 'enclosing if/elif for verdict=n/a not found');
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
    assert.ok(startIdx >= 0, 'opening if for verdict=n/a block not found');
  }

  let endIdx = -1;
  for (let i = naIdx + 1; i < lines.length; i += 1) {
    if (lines[i].trimEnd() === `${indent}fi`) {
      endIdx = i;
      break;
    }
  }
  assert.ok(endIdx >= 0, 'closing fi for verdict=n/a block not found');

  const producerWindow = lines
    .slice(Math.max(0, startIdx - 10), startIdx)
    .join('\n');
  assert.match(
    producerWindow,
    /gh api .*pulls\/\$\{PR_NUMBER\}\/files.*--paginate/,
    'skip-block file-list producer must paginate the full PR file list',
  );
  assert.match(
    producerWindow,
    /\.filename/,
    'skip-block file-list producer must extract .filename',
  );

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
    'behavioural-path exclusion must precede the inert-extension n/a branch',
  );

  const naLine = branchHeaders[naPos].line.trim();
  const extBranch = naLine.match(
    /^elif\s+!\s+grep\s+-qvE\s+'([^']+)'\s+<<<\s+"\$([a-zA-Z_][a-zA-Z0-9_]*)";\s*then$/,
  );
  assert.ok(
    extBranch,
    `n/a branch must be a negated grep -qvE over a quoted path-list var, got: ${naLine}`,
  );
  const listVar = extBranch[2];
  const extMatch = extBranch[1].match(/^(?:\\\.|\[\.\])\(([a-z0-9|]+)\)\$$/);
  assert.ok(extMatch, `extension allowlist not parsed out of: ${naLine}`);
  const extensions = extMatch[1].split('|');

  // Collect exclusions from every branch preceding the n/a check so a new
  // `elif grep -qE` widens the compared set instead of escaping the guard.
  const prefixes = [];
  for (let i = 0; i < naPos; i += 1) {
    const header = branchHeaders[i].line.trim();
    const pathBranch = header.match(
      /^(?:if|elif)\s+grep\s+-qE\s+'([^']+)'\s+<<<\s+"\$([a-zA-Z_][a-zA-Z0-9_]*)";\s*then$/,
    );
    assert.ok(pathBranch, `unexpected branch before n/a check: ${header}`);
    assert.equal(
      pathBranch[2],
      listVar,
      `exclusion branch reads "$${pathBranch[2]}" while n/a branch reads "$${listVar}"`,
    );
    for (const alt of splitTopLevelAlternation(pathBranch[1])) {
      const m = alt.match(/^\(\^\|\/\)([^()|]+)\/$/);
      assert.ok(
        m,
        `path-exclusion branch must anchor at any depth with (^|/).../: ${alt} (from ${header})`,
      );
      prefixes.push(`${m[1].replace(/\\(.)/g, '$1')}/`);
    }
  }

  return { extensions, prefixes, listVar, blockScript: blockLines.join('\n') };
}

function runSkipBlock(blockScript, listVar, files) {
  const dir = mkdtempSync(join(tmpdir(), 'qwen-merge-gate-guard-'));
  const outFile = join(dir, 'github-output.txt');
  writeFileSync(outFile, '', 'utf8');
  const childEnv = { ...process.env };
  for (const key of STRIPPED_GITHUB_VARS) delete childEnv[key];
  childEnv.GITHUB_OUTPUT = outFile;
  childEnv.PR_NUMBER = '18653';
  childEnv.FILES = files;
  try {
    const script = [
      'set -euo pipefail',
      `${listVar}="$FILES"`,
      blockScript,
    ].join('\n');
    const proc = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: childEnv,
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

function paragraph(page, marker) {
  const text = read(page);
  const start = text.indexOf(marker);
  assert.ok(start >= 0, `${page} carries "${marker}"`);
  const end = text.indexOf('\n\n', start);
  return text.slice(start, end === -1 ? undefined : end);
}

function mergeGateSection(page, num) {
  const lines = read(page).split('\n');
  const start = lines.findIndex((l) =>
    l.startsWith(`#### ${num}. Meet the Merge Gate`),
  );
  assert.ok(start >= 0, `${page} carries section ${num}`);
  let inDetails = false;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^<details>/.test(lines[i])) inDetails = true;
    else if (/^<\/details>/.test(lines[i])) inDetails = false;
    else if (!inDetails && /^#{1,4} /.test(lines[i])) {
      end = i;
      break;
    }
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
  it('parses non-empty rules and executes the live skip block unmodified', () => {
    const workflow = read('.github/workflows/qwen-triage.yml');
    const { extensions, prefixes, listVar, blockScript } = skipRule(workflow);
    assert.ok(extensions.length > 0, 'inert extensions parsed');
    assert.ok(prefixes.length > 0, 'path-exclusion prefixes parsed');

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
  });

  for (const { file: page } of PAGES) {
    for (const { lang, marker, required } of NA_COPIES) {
      it(`${page} (${lang}) matches the lane's skip rule, anchoring, and comment form`, () => {
        const workflow = read('.github/workflows/qwen-triage.yml');
        const { extensions, prefixes } = skipRule(workflow);
        const para = paragraph(page, marker);
        assert.deepEqual(
          tokens(para, /`\.([a-z0-9]+)`/g),
          [...extensions].sort(),
        );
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
    assert.match(
      onBlock,
      /pull_request_target:\s*\n\s*types:\s*\['opened',\s*'synchronize',\s*'reopened',\s*'ready_for_review'\]/,
      'pull_request_target trigger must list all four automatic-verify events',
    );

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
      /^\s*if \[ "\$PR_HEAD_REPO" != "\$GITHUB_REPOSITORY" \]; then\n[\s\S]*?^\s*exit 0\n^\s*fi$/m,
      'automatic verify requires a same-repo branch and exits',
    );
    assert.match(
      autoBlock,
      /^\s*case "\$author_perm" in\n^\s*admin\|maintain\|write\)\n[\s\S]*?^\s*echo "verify_lane=true" >> "\$GITHUB_OUTPUT"$/m,
      'automatic verify gates verify_lane=true on write permission',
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
