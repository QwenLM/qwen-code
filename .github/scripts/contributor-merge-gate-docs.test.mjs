/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const read = (p) => readFileSync(root + p, 'utf8');

// The contributor guide restates the lane's skip rule in four prose copies
// (two pages, two languages). Nothing else binds them to the workflow, so a
// widened gate would leave a page publishing a rule the lane no longer uses.
const PAGES = ['CONTRIBUTING.md', 'docs/developers/contributing.md'];
const COPIES = [
  ['en', 'Deep verification applies to changes it can execute.'],
  ['zh', '深度验证只针对它能执行的改动。'],
];

function laneRule() {
  const lines = read('.github/workflows/qwen-triage.yml').split('\n');
  const extLines = lines.filter((l) => l.includes("grep -qvE '\\.(md|"));
  const pathLines = lines.filter((l) => l.includes("if grep -qE '(^|/)"));
  // Taking the first match would silently read the wrong rule if a second
  // same-shaped line ever appeared, so require the anchor to be unique.
  assert.equal(extLines.length, 1, 'exactly one extension allowlist line');
  assert.equal(pathLines.length, 1, 'exactly one path-exclusion line');
  const [extLine] = extLines;
  const [pathLine] = pathLines;

  const extensions = extLine.match(/\\\.\(([a-z|]+)\)\$/)[1].split('|');
  const prefixes = [...pathLine.matchAll(/\(\^\|\/\)([^|']+)\/(?=[|'])/g)].map(
    (m) => `${m[1].replace(/\\/g, '')}/`,
  );
  return { extensions, prefixes };
}

function paragraph(page, marker) {
  const text = read(page);
  const start = text.indexOf(marker);
  assert.ok(start >= 0, `${page} carries "${marker}"`);
  const end = text.indexOf('\n\n', start);
  return text.slice(start, end === -1 ? undefined : end);
}

const tokens = (para, re) => [...para.matchAll(re)].map((m) => m[1]).sort();

describe('contributor merge-gate skip rule stays bound to the lane', () => {
  it('reads a non-empty rule out of the workflow', () => {
    const { extensions, prefixes } = laneRule();
    assert.ok(extensions.length > 0);
    assert.equal(prefixes.length, 3);
  });

  for (const page of PAGES) {
    for (const [lang, marker] of COPIES) {
      it(`${page} (${lang}) lists exactly the lane's extensions and exclusions`, () => {
        const { extensions, prefixes } = laneRule();
        const para = paragraph(page, marker);
        assert.deepEqual(tokens(para, /`\.([a-z]+)`/g), [...extensions].sort());
        assert.deepEqual(tokens(para, /`([^`]+\/)`/g), [...prefixes].sort());
      });
    }
  }
});
