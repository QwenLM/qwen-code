/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const workflow = parse(
  readFileSync('.github/workflows/verify-landlock-helper.yml', 'utf8'),
);

describe('Landlock workflow and the settings package', () => {
  it.each(['pull_request', 'push'])(
    'validates the settings writer in the settings package on %s',
    (event) => {
      expect(workflow.on[event].paths).toContain(
        'packages/settings/src/utils/write-with-backup*',
      );
    },
  );

  it('runs each native Windows test from the package that holds it', () => {
    const files = workflow.jobs.windows.steps
      .filter((step) => step.run?.startsWith('npx vitest run '))
      .flatMap((step) =>
        step.run
          .slice('npx vitest run '.length)
          .split(' ')
          .map((file) => join(step['working-directory'], file)),
      );
    expect(files).toContain(
      join('packages/settings', 'src/utils/write-with-backup.windows.test.ts'),
    );
    expect(files).toContain(
      join('packages/cli', 'src/utils/flush-output.test.ts'),
    );
    for (const file of files) expect(existsSync(file), file).toBe(true);
  });
});
