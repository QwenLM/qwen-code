/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => readFileSync(join(root, p), 'utf8');

// The contributor guide restates the lane's skip rule in four prose copies
// (two pages, two languages). Nothing else binds them to the workflow, so a
// widened gate would leave a page publishing a rule the lane no longer uses.
const PAGES = ['CONTRIBUTING.md', 'docs/developers/contributing.md'];
const EN_MARKER = 'Deep verification applies to changes it can execute.';
const ZH_MARKER = '深度验证只针对它能执行的改动。';

function laneRule() {
  const workflow = read('.github/workflows/qwen-triage.yml');
  const extLine = workflow
    .split('\n')
    .find((l) => l.includes("grep -qvE '\\.(md|"));
  const pathLine = workflow
    .split('\n')
    .find((l) => l.includes("if grep -qE '(^|/)"));
  if (!extLine) throw new Error('workflow extension allowlist line not found');
  if (!pathLine) throw new Error('workflow path-exclusion line not found');

  const extensions = extLine.match(/\\\.\(([a-z|]+)\)\$/)[1].split('|');
  const prefixes = [...pathLine.matchAll(/\(\^\|\/\)([^|']+)\/(?=[|'])/g)].map(
    (m) => `${m[1].replace(/\\/g, '')}/`,
  );
  return { extensions, prefixes };
}

function paragraph(page, marker) {
  const text = read(page);
  const start = text.indexOf(marker);
  expect(start, `${page} carries "${marker}"`).toBeGreaterThanOrEqual(0);
  const end = text.indexOf('\n\n', start);
  return text.slice(start, end === -1 ? undefined : end);
}

const tokens = (para, re) => [...para.matchAll(re)].map((m) => m[1]).sort();

describe('contributor merge-gate skip rule stays bound to the lane', () => {
  const { extensions, prefixes } = laneRule();

  it('reads a non-empty rule out of the workflow', () => {
    expect(extensions.length).toBeGreaterThan(0);
    expect(prefixes.length).toBe(3);
  });

  for (const page of PAGES) {
    for (const [lang, marker] of [
      ['en', EN_MARKER],
      ['zh', ZH_MARKER],
    ]) {
      it(`${page} (${lang}) lists exactly the lane's extensions and exclusions`, () => {
        const para = paragraph(page, marker);
        expect(tokens(para, /`\.([a-z]+)`/g)).toEqual([...extensions].sort());
        expect(tokens(para, /`([^`]+\/)`/g)).toEqual([...prefixes].sort());
      });
    }
  }
});
