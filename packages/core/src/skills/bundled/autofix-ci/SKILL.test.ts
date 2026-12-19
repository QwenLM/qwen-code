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
  it('parses cleanly with disable-model-invocation so it consumes zero listing budget', () => {
    const content = readFileSync(SKILL_PATH, 'utf8');
    const config = parseSkillContent(content, SKILL_PATH);
    expect(config.name).toBe('autofix-ci');
    expect(config.disableModelInvocation).toBe(true);
    expect(config.description.length).toBeGreaterThan(20);
    expect(config.allowedTools).toContain('autofix_ci(command:probe)');
    expect(config.body).toContain('Fail-before reproduction is mandatory');
    expect(config.body).toContain('Draft PR');
    // Must remain repository-agnostic.
    expect(content).not.toMatch(/QwenLM\/qwen-code/i);
  });
});
