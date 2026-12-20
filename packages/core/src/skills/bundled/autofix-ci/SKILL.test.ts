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
    // Read-only probe stays auto-allowed by the tool default; it is not
    // pre-granted here because that would also override the deliberate ask
    // default for probe(apply_rerun: true).
    expect(config.allowedTools).not.toContain('autofix_ci(command:probe)');
    expect(config.allowedTools).toContain('autofix_ci(command:prepare)');
    expect(config.allowedTools).toContain('autofix_ci(command:publish)');
    expect(config.allowedTools).toContain('autofix_ci(command:reconcile)');
    expect(config.allowedTools).toContain('autofix_ci(command:cleanup)');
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
