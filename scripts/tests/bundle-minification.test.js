/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';

const build = vi.hoisted(() => vi.fn(async () => ({ metafile: {} })));
vi.mock('esbuild', () => ({ default: { build } }));
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal()),
  rmSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

it('keeps runtime names in the minified CLI and independent bundles', async () => {
  await import('../../esbuild.config.js');
  const entries = build.mock.calls.flatMap(([options]) => {
    if (!options.minify) return [];
    expect(options.keepNames).toBe(true);
    expect(options.mangleProps).toBeUndefined();
    return Object.values(options.entryPoints);
  });
  expect(entries).toEqual(
    expect.arrayContaining([
      'packages/cli/src/cli.ts',
      'packages/core/src/services/execution-worker-main.ts',
      'packages/core/src/utils/filesearch/fzfWorker.ts',
      'packages/core/src/tools/glob-search-worker.ts',
      'packages/core/src/mods/mod-worker.ts',
      'packages/core/src/code-mode/host.ts',
      'integrations/external-context/src/bundled-mem0.ts',
      'integrations/external-context/src/write-confirmation.ts',
      'packages/worker-gateway/src/cli.ts',
    ]),
  );
});
