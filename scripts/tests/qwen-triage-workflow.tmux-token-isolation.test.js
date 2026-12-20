/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const workflow = parse(
  readFileSync('.github/workflows/qwen-triage.yml', 'utf8'),
);

describe('qwen-triage tmux-testing token isolation (Batch 2)', () => {
  it('keeps tmux-testing strictly read-only and free of write PATs', () => {
    const tmuxJob = workflow.jobs['tmux-testing'];
    expect(tmuxJob).toBeDefined();
    expect(tmuxJob.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
    });

    const jobText = JSON.stringify(tmuxJob);
    expect(jobText).not.toContain('CI_BOT_PAT');
    expect(jobText).not.toContain('QWEN_CODE_BOT_TOKEN');

    const resolveStep = tmuxJob.steps.find(
      (step) => step.name === 'Resolve PR and check state',
    );
    expect(resolveStep).toBeDefined();
    expect(resolveStep.env?.GH_TOKEN).toBe('${{ secrets.GITHUB_TOKEN }}');
  });
});
