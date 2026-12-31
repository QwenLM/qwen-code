/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const skillDir = path.dirname(fileURLToPath(import.meta.url));

describe('review SKILL.md Step 2 nested rules loading', () => {
  it('passes --plan to review load-rules and documents nested AGENTS.md/QWEN.md loading', () => {
    const body = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
    const step2Start = body.indexOf('## Step 2: Load project review rules');
    const step3Start = body.indexOf('## Step 3:', step2Start);
    expect(step2Start).toBeGreaterThan(-1);
    expect(step3Start).toBeGreaterThan(step2Start);

    const step2 = body.slice(step2Start, step3Start);
    expect(step2).toContain('review load-rules <resolved_base_ref>');
    expect(step2).toContain('--plan <absolute-plan-path>');
    expect(step2).toContain('--path <repo-relative-file>');
    expect(step2).toContain('nested `<dir>/AGENTS.md` and `<dir>/QWEN.md`');
    expect(step2).toMatch(
      /fetch-pr --since.*repeat `load-rules`.*before `emit-workflow`/,
    );
    expect(step2).toContain('nested sections are filtered to the brief');
  });
});
