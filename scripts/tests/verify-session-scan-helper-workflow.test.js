/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const WORKFLOW = '.github/workflows/verify-session-scan-helper.yml';
const BATTERY = '.github/scripts/verify-session-scan-helper-parity.cjs';

const workflow = readFileSync(WORKFLOW, 'utf8');
const on = parse(workflow).on ?? parse(workflow)[true];

describe('verify-session-scan-helper triggers on its own parity battery', () => {
  // The assertion battery lives in a script, not inline in the workflow. If the
  // script is absent from a trigger path list, a PR that weakens an assertion
  // runs no lane at all and merges with every required check green.
  it('lists the battery script in the pull_request paths', () => {
    expect(on.pull_request.paths).toContain(BATTERY);
  });

  it('lists the battery script in the push paths', () => {
    expect(on.push.paths).toContain(BATTERY);
  });

  it('still lists the workflow file itself in both path lists', () => {
    expect(on.pull_request.paths).toContain(WORKFLOW);
    expect(on.push.paths).toContain(WORKFLOW);
  });

  it('invokes the battery script rather than carrying it inline', () => {
    expect(workflow).toContain(`node ${BATTERY}`);
    expect(workflow).not.toContain("node -e '");
  });

  it('has the battery script present in the tree', () => {
    expect(existsSync(BATTERY)).toBe(true);
  });
});
