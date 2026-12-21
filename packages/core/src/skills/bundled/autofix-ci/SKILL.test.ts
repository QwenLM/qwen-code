/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseSkillContent } from '../../skill-load.js';

const SKILL_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'SKILL.md',
);

describe('bundled autofix-ci skill', () => {
  it('parses cleanly and stays runtime-gated while granting its helpers', () => {
    const content = readFileSync(SKILL_PATH, 'utf8');
    const config = parseSkillContent(content, SKILL_PATH);
    expect(config.name).toBe('autofix-ci');
    // Must be model-invocable so cron ticks (plain prompts) can load the
    // skill body; SkillManager gates listing on session activation.
    expect(config.disableModelInvocation).toBeFalsy();
    expect(config.description.length).toBeGreaterThan(20);
    expect(config.description.length).toBeLessThanOrEqual(160);
    // Only read-only helpers are pre-granted; mutating helpers and cron_create
    // stay governed by normal approval / gate confirmation (pre-granting bare
    // cron_create would cause assertGateApproved to reject gated --watch tasks).
    expect(config.allowedTools).toContain('autofix_ci(command:status)');
    expect(config.allowedTools).toContain('autofix_ci(command:ci-log)');
    expect(config.allowedTools).toContain('cron_list');
    for (const restricted of [
      'autofix_ci(command:probe)',
      'autofix_ci(command:prepare)',
      'autofix_ci(command:publish)',
      'autofix_ci(command:rerun)',
      'autofix_ci(command:reconcile)',
      'autofix_ci(command:cleanup)',
      'cron_create',
      'cron_delete',
    ]) {
      expect(config.allowedTools).not.toContain(restricted);
    }
    expect(config.body).toContain('Fail-before reproduction is mandatory');
    expect(config.body).toContain('Draft PR');
    expect(config.body).toContain('command:"status", branch: <name>');
    // Every cleanup call must forward the selected/prepared branch so cleanup
    // never falls back to the configured default branch's worktree.
    const cleanupCalls = [
      ...content.matchAll(/autofix_ci\(command:"cleanup"([^)]*)\)/g),
    ];
    expect(cleanupCalls.length).toBeGreaterThanOrEqual(4);
    for (const call of cleanupCalls) {
      expect(call[1]).toContain('branch:');
    }
    expect(config.body).toContain('command:"cleanup", branch: <branch>');
    expect(config.body).toContain(
      'carry the `branch` returned by `prepare` through success, triage, and refusal cleanup',
    );
    expect(config.body).toContain('unless `next` is `report`');
    expect(config.body).toContain(
      'autofix-ci probe --gate --apply-rerun --branch <resolved-branch>',
    );
    expect(config.body).toContain(
      '/autofix-ci tick --branch <resolved-branch>',
    );
    // Must remain repository-agnostic.
    expect(content).not.toMatch(/QwenLM\/qwen-code/i);
  });
});
