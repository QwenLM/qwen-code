/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// A mutable `@v4` runs whatever the tag points at when the job starts, and the
// release lanes here hold `id-token: write` and registry credentials. Ad-hoc
// sweeps pinned the refs once and nothing kept them pinned: every `.uses`
// assertion under scripts/tests is step-specific, and build-and-publish-image,
// cd-mobile-mcp and verify-landlock-helper had none at all. One hand edit or a
// merge-resolution take-theirs turned a pin back into a tag with the suite
// green. The sub-path form matters: `actions/cache/restore@<sha>` and
// `github/codeql-action/init@<sha>` are legitimate and a bare `owner/repo@sha`
// pattern would reject them.
const PINNED = /^[\w.-]+(?:\/[\w.-]+)+@[0-9a-f]{40}$/;
const WORKFLOW_DIR = '.github/workflows';

const workflowFiles = readdirSync(WORKFLOW_DIR).filter(
  (name) => name.endsWith('.yml') || name.endsWith('.yaml'),
);

const externalUses = (file) => {
  const workflow = parse(readFileSync(join(WORKFLOW_DIR, file), 'utf8'));
  const found = [];
  for (const job of Object.values(workflow.jobs ?? {})) {
    for (const step of job.steps ?? []) {
      if (!step.uses || step.uses.startsWith('./')) continue;
      found.push(step.uses);
    }
  }
  return found;
};

describe('workflow action pins', () => {
  it.each(workflowFiles)('%s uses only commit-pinned actions', (file) => {
    const unpinned = externalUses(file).filter((uses) => !PINNED.test(uses));
    expect(
      unpinned,
      `${file} must pin every remote uses: to a 40-hex SHA`,
    ).toEqual([]);
  });

  it('resolves reusable workflows and sub-path actions it must accept', () => {
    for (const uses of [
      'actions/checkout@11d5960a326750d5838078e36cf38b85af677262',
      'actions/cache/restore@0057852bfaa89a56745cba8c7296529d2fc39830',
      'QwenLM/qwen-code/.github/workflows/reusable.yml@' + 'a'.repeat(40),
    ]) {
      expect(uses).toMatch(PINNED);
    }
    for (const uses of [
      'actions/checkout@v4',
      'actions/checkout@main',
      'dtolnay/rust-toolchain@1.97.1',
    ]) {
      expect(uses).not.toMatch(PINNED);
    }
  });
});
