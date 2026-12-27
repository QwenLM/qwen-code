/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptDir, '..', '..');
const workflowPath = join(
  repoRoot,
  '.github',
  'workflows',
  'qwen-code-pr-review.yml',
);

function getReviewStep() {
  const workflow = parse(readFileSync(workflowPath, 'utf8'));
  const steps = workflow.jobs['review-pr'].steps;
  return steps.find(
    (step) =>
      typeof step.run === 'string' &&
      step.run.includes('UPSTREAM_POOL_FILE="$proxy_pool"'),
  );
}

describe('qwen-code-pr-review workflow OpenAI pool routing', () => {
  it('prefers review-specific pool weights with fallback to shared pool weights', () => {
    const step = getReviewStep();
    expect(step).toBeDefined();
    expect(step.env.REVIEW_OPENAI_POOL_WEIGHTS).toBe(
      '${{ vars.QWEN_PR_REVIEW_OPENAI_POOL_WEIGHTS || vars.QWEN_OPENAI_POOL_WEIGHTS }}',
    );
  });

  it('syncs OPENAI_MODEL from OPENAI_PROXY_MODEL_FILE before notice and CLI launch', () => {
    const step = getReviewStep();
    expect(step).toBeDefined();
    const run = step.run;

    expect(run).toContain('proxy_model_file="$PROXY_STATE/model"');
    expect(run).toContain('OPENAI_PROXY_MODEL_FILE="$proxy_model_file"');
    expect(run).toContain('if [ -s "$proxy_model_file" ]; then');
    expect(run).toContain(
      'OPENAI_MODEL="$(tr -d \'\\r\\n\' < "$proxy_model_file")"',
    );

    const modelSyncIdx = run.indexOf('if [ -s "$proxy_model_file" ]; then');
    const noticeIdx = run.indexOf('echo "::notice title=Review model::');
    const modelArgsIdx = run.indexOf('MODEL_ARGS=(--model "$OPENAI_MODEL")');
    expect(modelSyncIdx).toBeGreaterThan(-1);
    expect(noticeIdx).toBeGreaterThan(modelSyncIdx);
    expect(modelArgsIdx).toBeGreaterThan(noticeIdx);
  });
});
