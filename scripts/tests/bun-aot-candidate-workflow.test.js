/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { expect, it } from 'vitest';

it('only builds AOT candidates on a manual main dispatch with read-only permissions', () => {
  const workflow = parse(
    readFileSync(
      new URL('../../.github/workflows/bun-aot-candidate.yml', import.meta.url),
      'utf8',
    ),
  );
  expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
  expect(workflow.permissions).toEqual({ contents: 'read' });
  expect(workflow.jobs.candidate.if).toBe("github.ref == 'refs/heads/main'");
  const steps = workflow.jobs.candidate.steps;
  expect(steps.at(-1).uses).toMatch(/^actions\/upload-artifact@/);
  expect(steps.at(-2).run).toContain('sha256sum -c SHA256SUMS');
  expect(steps.at(-2).run).toContain('installed-acp.mjs');
});
