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
// `docker://` steps run a container image, not a GitHub action repository,
// so they have no `owner/repo@sha` form to pin; local `./` actions are
// repo-reviewed code. The pin requirement covers remote action refs only.
const requiresPin = (uses) =>
  Boolean(uses) && !uses.startsWith('./') && !uses.startsWith('docker://');
const WORKFLOW_DIR = '.github/workflows';

const workflowFiles = readdirSync(WORKFLOW_DIR)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => join(WORKFLOW_DIR, name));
const actionDir = '.github/actions';
const manifests = readdirSync(actionDir, { recursive: true })
  .filter((name) => /(?:^|[/\\])action\.ya?ml$/.test(name))
  .map((name) => join(actionDir, name));

describe('workflow action pins', () => {
  it.each([...workflowFiles, ...manifests])(
    '%s uses only commit-pinned actions',
    (file) => {
      const doc = parse(readFileSync(file, 'utf8'));
      const jobs = Object.values(doc.jobs ?? {});
      const steps = jobs.flatMap((job) => job.steps ?? []);
      for (const { uses } of [...jobs, ...steps, ...(doc.runs?.steps ?? [])]) {
        if (requiresPin(uses)) expect(uses).toMatch(PINNED);
      }
    },
  );

  it('keeps Rust 1.97.1 on each CUA toolchain installation', () => {
    const path = join(WORKFLOW_DIR, 'cd-cua-driver.yml');
    const workflow = parse(readFileSync(path, 'utf8'));
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps ?? []) {
        if (step.uses?.startsWith('dtolnay/rust-toolchain@')) {
          expect(step.with?.toolchain).toBe('1.97.1');
        }
      }
    }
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

  it('exempts local and docker:// steps from the action-pin requirement', () => {
    for (const uses of [
      './.github/actions/local-composite',
      'docker://ghcr.io/acme/scanner:1.4.0',
      'docker://ghcr.io/acme/scanner@sha256:' + 'a'.repeat(64),
    ]) {
      expect(requiresPin(uses)).toBe(false);
    }
    for (const uses of [
      'actions/checkout@' + 'a'.repeat(40),
      'actions/checkout@v4',
      'QwenLM/qwen-code/.github/workflows/reusable.yml@' + 'a'.repeat(40),
    ]) {
      expect(requiresPin(uses)).toBe(true);
    }
  });
});
