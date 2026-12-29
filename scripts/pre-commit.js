/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { execSync } from 'node:child_process';
import lintStaged from 'lint-staged';
import { runLicenseHeaderCheck } from './check-license-headers.mjs';

try {
  // Get repository root
  const root = execSync('git rev-parse --show-toplevel').toString().trim();

  // Run lint-staged with API directly
  const passed = await lintStaged({ cwd: root });
  if (!passed) {
    process.exit(1);
  }

  // Enforce license headers on newly staged source/test files
  runLicenseHeaderCheck({ cwd: root, staged: true });

  process.exit(0);
} catch {
  // Exit with error code
  process.exit(1);
}
