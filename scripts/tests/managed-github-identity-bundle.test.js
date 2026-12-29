/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';

// Capture the real build options without cleaning or writing the shared dist.
const build = vi.hoisted(() => vi.fn(async () => ({ metafile: {} })));
vi.mock('esbuild', () => ({ default: { build } }));
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal()),
  rmSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

it('enables GitHub identity on the CLI build and ships the sibling worker', async () => {
  await import('../../esbuild.config.js');
  expect(build).toHaveBeenCalledWith(
    expect.objectContaining({
      entryPoints: expect.objectContaining({ cli: 'packages/cli/src/cli.ts' }),
      define: expect.objectContaining({
        __QWEN_GITHUB_IDENTITY_WORKER__: 'true',
      }),
    }),
  );
  expect(build).toHaveBeenCalledWith(
    expect.objectContaining({
      outfile: 'dist/managed-workspace-github-identity.mjs',
    }),
  );
});
