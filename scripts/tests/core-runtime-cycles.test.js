/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { buildImportGraph } from '../ci/select-affected-tests.mjs';

it('limits the number of Core modules in cycles that force full testing', () => {
  const { coreRuntimeSccNodes, forwardEdges } = buildImportGraph(
    process.cwd(),
    {
      workspaces: ['packages/core'],
    },
  );
  expect(
    forwardEdges.get('packages/core/src/models/model-catalog.ts'),
  ).toContain('packages/core/src/models/normalize-model-name.ts');
  expect(coreRuntimeSccNodes.size).toBeLessThanOrEqual(28);
});
