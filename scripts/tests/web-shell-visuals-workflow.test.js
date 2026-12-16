/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The base-capture allowlist is the only thing that gives a visual spec a
// merge-base baseline. A spec dropped from it still renders in the after arm,
// so every view it owns is silently stamped "new scenario" on every PR with the
// whole job green. Pin the membership and the existence of every listed file.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);
const workflow = parse(
  readFileSync(
    path.join(repoRoot, '.github/workflows/web-shell-visuals.yml'),
    'utf8',
  ),
);
const visualsDir = path.join(repoRoot, 'packages/web-shell/client/e2e/visuals');

function beforeSpecs() {
  const steps = Object.values(workflow.jobs).flatMap((job) => job.steps ?? []);
  const step = steps.find(
    (candidate) => candidate.name === 'Capture before (base) screenshots',
  );
  expect(step).toBeDefined();
  return [...new Set(step.run.match(/[\w.-]+\.spec\.ts/g) ?? [])];
}

describe('web-shell visuals base-capture allowlist', () => {
  it('captures the transcript-too-large recovery views against the base', () => {
    expect(beforeSpecs()).toContain('transcript-too-large.spec.ts');
  });

  it('lists only spec files that exist', () => {
    const specs = beforeSpecs();
    expect(specs.length).toBeGreaterThan(0);
    for (const spec of specs) {
      expect(existsSync(path.join(visualsDir, spec)), spec).toBe(true);
    }
  });
});
