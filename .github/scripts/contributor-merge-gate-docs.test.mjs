/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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
    anyDepth: 'at any depth',
  },
  {
    lang: 'zh',
    marker: '深度验证只针对它能执行的改动。',
    anyDepth: '任意层级',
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
    /^elif\s+!\s+grep\s+-qvE\s+'([^']+)'\s+<<<\s+"\$files";\s*then$/,
  );
  assert.ok(
    extBranch,
    `n/a branch must be a negated grep -qvE over "$files", got: ${naLine}`,
  );
  const extMatch = extBranch[1].match(/^(?:\\\.|\[\.\])\(([a-z0-9|]+)\)\$$/);
  assert.ok(extMatch, `extension allowlist not parsed out of: ${naLine}`);
  const extensions = extMatch[1].split('|');

  // Collect exclusions from every branch preceding the n/a check so a new
  // `elif grep -qE` widens the compared set instead of escaping the guard.
  const prefixes = [];
  for (let i = 0; i < naPos; i += 1) {
    const header = branchHeaders[i].line.trim();
    const pathBranch = header.match(
      /^(?:if|elif)\s+grep\s+-qE\s+'([^']+)'\s+<<<\s+"\$files";\s*then$/,
    );
    assert.ok(pathBranch, `unexpected branch before n/a check: ${header}`);
    for (const alt of splitTopLevelAlternation(pathBranch[1])) {
      const m = alt.match(/^\(\^\|\/\)([^()|]+)\/$/);
      assert.ok(
        m,
        `path-exclusion branch must anchor at any depth with (^|/).../: ${alt} (from ${header})`,
      );
      prefixes.push(`${m[1].replace(/\\(.)/g, '$1')}/`);
    }
  }

  return { extensions, prefixes, blockScript: blockLines.join('\n') };
}

function runSkipBlock(blockScript, files) {
  const verdictRe =
    /echo\s+["']verdict=n\/a["']\s+>>\s+["']\$GITHUB_OUTPUT["']/;
  assert.match(blockScript, verdictRe, 'skip block sets verdict=n/a');
  const script = [
    'set -euo pipefail',
    'files="$FILES"',
    blockScript
      .replace(/echo\s+["']::notice::[^\n]*\n/g, '')
      .replace(verdictRe, 'echo NA')
      .replace(
        /echo\s+["']decision=na["']\s+>>\s+["']\$GITHUB_OUTPUT["']/g,
        ':',
      ),
    'echo RUN',
  ].join('\n');
  const proc = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: { ...process.env, FILES: files },
  });
  assert.equal(proc.error ?? null, null, `bash failed: ${proc.error}`);
  assert.equal(
    proc.status,
    0,
    `skip block failed (${proc.status}): ${proc.stderr}`,
  );
  return proc.stdout.trim().split('\n').pop();
}

function paragraph(page, marker) {
  const text = read(page);
  const start = text.indexOf(marker);
  assert.ok(start >= 0, `${page} carries "${marker}"`);
  const end = text.indexOf('\n\n', start);
  return text.slice(start, end === -1 ? undefined : end);
}

function mergeGateSection(page, num) {
  const text = read(page);
  const start = text.indexOf(`#### ${num}. Meet the Merge Gate`);
  assert.ok(start >= 0, `${page} carries section ${num}`);
  const end = text.indexOf('</details>', start);
  assert.ok(end >= 0, `${page} closes its Chinese disclosure block`);
  return text
    .slice(start, end + '</details>'.length)
    .replace(`#### ${num}.`, '#### N.')
    .replace(`**${num}. `, '**N. ');
}

const tokens = (para, re) => [...para.matchAll(re)].map((m) => m[1]).sort();

describe('contributor merge-gate skip rule stays bound to the lane', () => {
  it('parses non-empty rules and executes the live skip block semantically', () => {
    const workflow = read('.github/workflows/qwen-triage.yml');
    const { extensions, prefixes, blockScript } = skipRule(workflow);
    assert.ok(extensions.length > 0, 'inert extensions parsed');
    assert.ok(prefixes.length > 0, 'path-exclusion prefixes parsed');

    for (const ext of extensions) {
      assert.equal(
        runSkipBlock(blockScript, `docs/sample.${ext}`),
        'NA',
        `.${ext} must classify n/a`,
      );
      assert.equal(
        runSkipBlock(blockScript, `docs/sample.${ext.toUpperCase()}`),
        'RUN',
        `uppercase .${ext.toUpperCase()} must stay eligible`,
      );
    }
    for (const nonInert of [
      'LICENSE',
      'packages/desktop/src-tauri/icons/icon.ico',
      'packages/core/src/index.ts',
    ]) {
      assert.equal(
        runSkipBlock(blockScript, nonInert),
        'RUN',
        `${nonInert} must not classify n/a`,
      );
    }
    for (const prefix of prefixes) {
      assert.equal(
        runSkipBlock(blockScript, `${prefix}README.md`),
        'RUN',
        `root ${prefix} must override inert extension`,
      );
      assert.equal(
        runSkipBlock(blockScript, `packages/example/${prefix}README.md`),
        'RUN',
        `nested ${prefix} must override inert extension`,
      );
    }
  });

  for (const { file: page } of PAGES) {
    for (const { lang, marker, anyDepth } of NA_COPIES) {
      it(`${page} (${lang}) matches the lane's skip rule, anchoring, and comment form`, () => {
        const workflow = read('.github/workflows/qwen-triage.yml');
        const { extensions, prefixes } = skipRule(workflow);
        const para = paragraph(page, marker);
        assert.deepEqual(
          tokens(para, /`\.([a-z0-9]+)`/g),
          [...extensions].sort(),
        );
        assert.deepEqual(tokens(para, /`([^`]+\/)`/g), [...prefixes].sort());
        assert.ok(
          para.includes(anyDepth),
          `${page} (${lang}) must state any-depth matching ("${anyDepth}")`,
        );
        assert.ok(
          para.includes('`@qwen-code /verify`'),
          `${page} (${lang}) must name the invocable "@qwen-code /verify" comment form`,
        );
      });
    }
  }

  it('keeps the automatic-verify trigger and silent n/a publisher aligned with all four copies', () => {
    const workflow = read('.github/workflows/qwen-triage.yml');
    const auth = jobLines(workflow, 'authorize').join('\n');
    const autoStart = auth.indexOf('VERIFY_ON_PUSH_DISABLED');
    assert.ok(autoStart >= 0, 'automatic verify block start not found');
    const autoEnd = auth.indexOf('case "$EVENT_NAME" in', autoStart);
    assert.ok(autoEnd > autoStart, 'automatic verify block end not found');
    const autoBlock = auth.slice(autoStart, autoEnd);
    assert.match(
      autoBlock,
      /^\s*opened\|synchronize\|reopened\|ready_for_review\)\s*;;$/m,
      'automatic verify push/PR action set',
    );
    assert.match(
      autoBlock,
      /^\s*if \[ "\$PR_DRAFT" = 'true' \]; then$/m,
      'automatic verify skips draft PRs',
    );
    assert.match(
      autoBlock,
      /^\s*if \[ "\$PR_HEAD_REPO" != "\$GITHUB_REPOSITORY" \]; then$/m,
      'automatic verify requires a same-repo branch',
    );
    assert.match(
      autoBlock,
      /^\s*case "\$author_perm" in$/m,
      'automatic verify checks author permission',
    );
    assert.match(
      autoBlock,
      /^\s*admin\|maintain\|write\)$/m,
      'automatic verify gates on write permission',
    );
    assert.match(
      autoBlock,
      /^\s*\*\) exit 0 ;;$/m,
      'non-matching PR actions exit before verification',
    );

    const publish = jobLines(workflow, 'publish-verify').join('\n');
    const silentMatch = publish.match(
      /if\s+\[\s+"?\$\{AUTOMATIC_ROUND[^]*?exit 0/,
    );
    assert.ok(silentMatch, 'automatic n/a publisher block not found');
    assert.match(
      silentMatch[0],
      /VERDICT[\s\S]*?n\/a[\s\S]*?no notice posted/,
      'automatic n/a round posts no comment',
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
